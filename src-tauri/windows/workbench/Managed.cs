// Windows workbench addition to the AliasMode fork. Apache-2.0.
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.Linq;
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
        private readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer { Interval = 45 };
        private DateTime fastUntil;
        private Task<List<Browser.Engine>> scan;
        private List<Browser.Engine> engines = new List<Browser.Engine>();
        private DateTime nextScan;
        private Desk desk;
        private volatile bool ended;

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
            fastUntil = DateTime.UtcNow.AddSeconds(3);
            nextScan = DateTime.MinValue;
            pending[id] = DateTime.UtcNow.AddSeconds(verb == "open" ? 120 : 12);
        }

        private void ForgetPending() {
            starting.Clear();
            pending.Clear();
            background.Clear();
        }

        private void Tick() {
            if (ended) {
                timer.Stop();
                if (desk != null) desk.ReleaseAll();
                if (desk == null) ExitThread();
                else desk.FormClosed += delegate { ExitThread(); };
                return;
            }
            string command;
            while (commands.TryDequeue(out command)) {
                string[] fields = command.Split(' ');
                foreach (string id in fields.Skip(1)) Request(fields[0], id);
            }
            // Use a short interval only while a launch is expected. Never
            // overlap WMI scans or keep polling for windows when idle.
            int interval = pending.Count == 0 ? 45 : DateTime.UtcNow < fastUntil ? 15 : 120;
            if (timer.Interval != interval) timer.Interval = interval;
            if (pending.Count == 0) {
                engines.Clear();
                if (scan != null && scan.IsCompleted) {
                    if (scan.IsFaulted) System.Diagnostics.Debug.WriteLine(scan.Exception);
                    scan = null;
                }
                return;
            }
            try {
                if (scan != null && scan.IsCompleted) {
                    var complete = scan;
                    scan = null;
                    engines = complete.GetAwaiter().GetResult();
                }
                if (scan == null && DateTime.UtcNow >= nextScan) {
                    nextScan = DateTime.UtcNow.AddMilliseconds(interval == 15 ? 85 : 300);
                    scan = Task.Run(() => Browser.Discover(Program.Runtime, profiles));
                }
                var found = Browser.WindowsFor(engines.Where(e => pending.ContainsKey(e.Id)));
                foreach (var id in pending.Keys.ToArray()) {
                    if (!pending.ContainsKey(id)) continue;
                    var matches = found.Where(b => b.Id == id && b.Alive).ToArray();
                    if (matches.Length == 1) {
                        pending.Remove(id);
                        bool activate = !background.Remove(id);
                        // The first ready browser wins. A later sibling in
                        // this batch must not replace the page being read.
                        background.UnionWith(pending.Keys);
                        try { Dock(matches[0], activate); }
                        catch { matches[0].RevealIfUndocked(); throw; }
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
                MessageBox.Show(ex.Message, "AliasMode · 单窗口");
            }
        }

        private void Dock(Browser b, bool activate) {
            if (desk == null) {
                // Hide the first top-level browser before constructing the
                // WinForms controls, which can be slow on a cold start.
                b.Prepare();
                try {
                    desk = new Desk(new List<Browser> { b });
                    desk.CloseRequested += ForgetPending;
                    desk.FormClosed += delegate {
                        desk = null;
                        ForgetPending();
                    };
                    desk.Show();
                } catch {
                    desk = null;
                    b.Restore();
                    throw;
                }
            } else {
                desk.Append(b, activate);
            }
        }

        protected override void Dispose(bool disposing) {
            if (disposing) timer.Dispose();
            base.Dispose(disposing);
        }
    }
}
