// Windows workbench addition to the AliasMode fork. Apache-2.0.
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace AliasMode.Workbench {
    // One UI thread owns every attachment. Only scan while an explicit dashboard
    // open is pending, and never take over other windows after "Restore".
    internal sealed class Managed : ApplicationContext {
        private readonly string profiles;
        private readonly ConcurrentQueue<string> commands = new ConcurrentQueue<string>();
        private readonly Dictionary<string, DateTime> pending = new Dictionary<string, DateTime>();
        private readonly HashSet<string> starting = new HashSet<string>();
        private readonly HashSet<string> background = new HashSet<string>();
        private readonly HashSet<string> batchIds = new HashSet<string>();
        private DateTime batchDeadline, revealAfter;
        private readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer { Interval = 45 };
        private Task<List<Browser.Engine>> scan;
        private List<Browser.Engine> engines = new List<Browser.Engine>();
        private readonly Dictionary<int, Browser.StartupGuard> guards = new Dictionary<int, Browser.StartupGuard>();
        private DateTime nextScan;
        private DateTime nextEarlyScan;
        private readonly uint[] processIds = new uint[4096];
        private readonly HashSet<uint> knownPids = new HashSet<uint>();
        [DllImport("kernel32.dll")]
        private static extern bool K32EnumProcesses([Out] uint[] ids, int bytes, out int used);

        // Use a PID change only as a wakeup. Browser.Discover still authenticates
        // the image path, launch marker, profile directory and process generation.
        // Slow proxy checks should not generate a stream of expensive WMI queries.
        private bool NewProcessStarted() {
            int used;
            if (!K32EnumProcesses(processIds, processIds.Length * 4, out used) ||
                used == processIds.Length * 4) return true;
            bool changed = false;
            for (int i = 0; i < used / 4; i++) changed |= knownPids.Add(processIds[i]);
            return changed;
        }
        private Desk desk;
        private volatile bool ended;
        private bool notifyIdle = Environment.GetEnvironmentVariable("ALIASMODE_WORKBENCH_IDLE_NOTIFY") == "1";
        private long processed, notified;

        internal Managed(string root, TextReader input) {
            profiles = root;
            timer.Tick += delegate { Tick(); };
            timer.Start();
            new Thread(() => {
                try {
                    string line;
                    while ((line = input.ReadLine()) != null) commands.Enqueue(line);
                } catch (IOException) {
                    // The desktop process exited.
                } finally { ended = true; }
            }) { IsBackground = true }.Start();
        }

        private void Request(string verb, string id) {
            if (batchIds.Contains(id)) {
                batchDeadline = DateTime.UtcNow.AddSeconds(20);
                revealAfter = DateTime.UtcNow.AddMilliseconds(250);
            }
            if (verb == "cancel") {
                pending.Remove(id);
                starting.Remove(id);
                background.Remove(id);
                return;
            }
            if (verb == "ready") {
                // A release during startup wins over a late completion. Never
                // re-dock it or leave a newly created window inaccessible.
                if (!starting.Remove(id)) {
                    if (!pending.ContainsKey(id)) {
                        try {
                            var late = Browser.Discover(Program.Runtime, profiles).Where(e => e.Id == id && e.StartHidden);
                            foreach (var b in Browser.WindowsFor(late)) b.RevealIfUndocked();
                        } catch (Exception ex) { MessageBox.Show(ex.Message, "AliasMode · 单窗口"); }
                    }
                    return;
                }
                if (!pending.ContainsKey(id)) return;
            } else if (verb == "open") {
                starting.Add(id);
            } else if (verb != "show") return;
            if (desk != null && desk.ActivateProfile(id)) {
                pending.Remove(id);
                return;
            }
            nextScan = DateTime.MinValue;
            pending[id] = DateTime.UtcNow.AddSeconds(verb == "open" ? 120 : 12);
        }

        private void ForgetPending() {
            starting.Clear();
            pending.Clear();
            background.Clear();
            batchIds.Clear();
            ClearGuards();
        }

        private void ClearGuards() {
            foreach (var guard in guards.Values) guard.Dispose();
            guards.Clear();
        }

        private void WatchStartingWindows() {
            var wanted = engines.Where(e => e.StartHidden && pending.ContainsKey(e.Id)).ToArray();
            foreach (var pid in guards.Keys.ToArray()) {
                if (wanted.Any(e => guards[pid].Current(e))) continue;
                guards[pid].Dispose();
                guards.Remove(pid);
            }
            foreach (var e in wanted)
                if (!guards.ContainsKey(e.Pid)) guards.Add(e.Pid, new Browser.StartupGuard(e));
        }

        private void TakeGuard(Browser browser) {
            Browser.StartupGuard guard;
            if (!guards.TryGetValue(browser.Pid, out guard)) return;
            guard.Transfer(browser);
            guard.Dispose();
            guards.Remove(browser.Pid);
        }

        private void RevealBatch() {
            if (batchIds.Count == 0) return;
            var now = DateTime.UtcNow;
            int remaining = batchIds.Count(id => pending.ContainsKey(id) || starting.Contains(id));
            if (desk != null) desk.ShowProgress(batchIds.Count - remaining);
            if (remaining > 0 && (now < batchDeadline || desk == null || desk.PaneCount == 0)) return;
            if (now < revealAfter) return;
            batchIds.Clear();
            if (desk != null) desk.FinishStartup();
        }

        private void Tick() {
            if (ended) {
                timer.Stop();
                ClearGuards();
                if (desk != null) desk.ReleaseAll();
                if (desk == null) ExitThread();
                else desk.FormClosed += delegate { ExitThread(); };
                return;
            }
            string command;
            while (commands.TryDequeue(out command)) {
                processed++;
                string[] fields = command.Split(' ');
                if (desk == null && fields[0] == "open" && fields.Length > 2)
                    batchIds.UnionWith(fields.Skip(1));
                foreach (string id in fields.Skip(1)) Request(fields[0], id);
            }
            try {
                // Build the final owner before Chromium starts. Keep the same
                // HWND from the first progress frame to the selected pane.
                if (desk == null && batchIds.Count > 0)
                    OpenDesk(new List<Browser>());
                RevealBatch();
            } catch (Exception ex) {
                ForgetPending();
                if (desk != null) desk.ReleaseAll();
                MessageBox.Show(ex.Message, "AliasMode · 单窗口");
                return;
            }
            // Use a short interval only while a launch is expected. Never
            // overlap WMI scans or keep polling for windows when idle.
            // Proxy and binary checks can outlast a fixed warm-up. Keep the
            // fast path for every registered launch, including late siblings.
            bool launching = pending.Keys.Any(id => starting.Contains(id) || batchIds.Contains(id));
            int interval = pending.Count == 0 ? 45 : launching ? 15 : 60;
            if (timer.Interval != interval) timer.Interval = interval;
            if (pending.Count == 0) {
                knownPids.Clear();
                ClearGuards();
                engines.Clear();
                if (scan != null && scan.IsCompleted) {
                    if (scan.IsFaulted) System.Diagnostics.Debug.WriteLine(scan.Exception);
                    scan = null;
                }
                // Only the writer can know whether another command is in flight.
                // Stay alive until it acknowledges this exact sequence by closing stdin.
                if (notifyIdle && desk == null && scan == null && starting.Count == 0 &&
                    batchIds.Count == 0 && commands.IsEmpty && notified != processed) {
                    notified = processed;
                    try {
                        Console.Out.WriteLine("idle " + processed.ToString(System.Globalization.CultureInfo.InvariantCulture));
                        Console.Out.Flush();
                    } catch (IOException) { notifyIdle = false; }
                }
                return;
            }
            try {
                if (scan != null && scan.IsCompleted) {
                    var complete = scan;
                    scan = null;
                    engines = complete.GetAwaiter().GetResult();
                }
                var now = DateTime.UtcNow;
                if (scan == null && ((launching && now >= nextEarlyScan && NewProcessStarted()) || now >= nextScan)) {
                    nextEarlyScan = now.AddMilliseconds(40);
                    nextScan = now.AddMilliseconds(launching ? 250 : 180);
                    scan = Task.Run(() => Browser.Discover(Program.Runtime, profiles));
                }
                WatchStartingWindows();
                var found = Browser.WindowsFor(engines.Where(e => pending.ContainsKey(e.Id)));
                if (desk == null) {
                    // Suppress every ready sibling before constructing the first
                    // host. Cold WinForms startup must not leave the other
                    // browsers as independent taskbar candidates.
                    var batch = pending.Keys.Select(id => found.Where(b => b.Id == id && b.Alive).ToArray())
                        .Where(matches => matches.Length == 1).Take(4).Select(matches => matches[0]).ToList();
                    if (batch.Count > 0) {
                        foreach (var b in batch) TakeGuard(b);
                        foreach (var b in batch) pending.Remove(b.Id);
                        background.UnionWith(pending.Keys);
                        revealAfter = DateTime.UtcNow.AddMilliseconds(250);
                        OpenDesk(batch);
                    }
                }
                foreach (var id in pending.Keys.ToArray()) {
                    if (!pending.ContainsKey(id)) continue;
                    var matches = found.Where(b => b.Id == id && b.Alive).ToArray();
                    if (matches.Length == 1) {
                        TakeGuard(matches[0]);
                        pending.Remove(id);
                        bool activate = !background.Remove(id);
                        // The first ready browser wins. A later sibling in
                        // this batch must not replace the page being read.
                        background.UnionWith(pending.Keys);
                        try { desk.Append(matches[0], activate); }
                        catch { matches[0].RevealIfUndocked(); throw; }
                        revealAfter = DateTime.UtcNow.AddMilliseconds(250);
                    } else if (pending[id] <= DateTime.UtcNow) {
                        foreach (var b in matches) b.RevealIfUndocked();
                        pending.Remove(id);
                        background.Remove(id);
                        if (!starting.Remove(id))
                            MessageBox.Show("没有找到唯一的环境窗口。请确认使用默认目录，每个环境只保留一个主窗口，再点「合并到工作台」。", "AliasMode · 单窗口");
                    }
                }
            } catch (Exception ex) {
                ForgetPending();
                if (desk != null) desk.FinishStartup();
                MessageBox.Show(ex.Message, "AliasMode · 单窗口");
            }
        }

        private void OpenDesk(List<Browser> batch) {
            try {
                foreach (var b in batch) b.Prepare();
                desk = new Desk(batch, batchIds.Count);
                desk.CloseRequested += ForgetPending;
                desk.FormClosed += delegate {
                    desk = null;
                    ForgetPending();
                };
                desk.Show();
            } catch (Exception failure) {
                desk = null;
                var errors = new List<Exception> { failure };
                foreach (var b in batch) {
                    try {
                        if (b.Attached) b.Restore();
                        else b.RevealIfUndocked();
                    } catch (Exception problem) { errors.Add(problem); }
                }
                if (errors.Count > 1) throw new AggregateException(errors);
                throw;
            }
        }

        protected override void Dispose(bool disposing) {
            if (disposing) { ClearGuards(); timer.Dispose(); }
            base.Dispose(disposing);
        }
    }
}
