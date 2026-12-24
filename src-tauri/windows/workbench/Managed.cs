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
        private readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer { Interval = 90 };
        private Task<List<Browser>> scan;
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
                return;
            }
            if (verb == "ready") {
                // An explicit restore or cancellation takes precedence over late completion.
                if (!starting.Remove(id) || !pending.ContainsKey(id)) return;
            } else if (verb == "open") {
                starting.Add(id);
            } else if (verb != "show") return;
            if (desk != null && desk.ActivateProfile(id)) {
                pending.Remove(id);
                return;
            }
            pending[id] = DateTime.UtcNow.AddSeconds(verb == "open" ? 120 : 12);
        }

        private void Tick() {
            if (ended) {
                timer.Stop();
                if (desk != null) desk.Close();
                if (desk == null) ExitThread();
                else desk.FormClosed += delegate { ExitThread(); };
                return;
            }
            string command;
            while (commands.TryDequeue(out command)) {
                string[] fields = command.Split(' ');
                foreach (string id in fields.Skip(1)) Request(fields[0], id);
            }
            if (pending.Count == 0) { scan = null; return; }
            if (scan != null && !scan.IsCompleted) return;
            if (scan != null) {
                var complete = scan;
                scan = null;
                try {
                    var found = complete.GetAwaiter().GetResult();
                    foreach (var id in pending.Keys.ToArray()) {
                        var matches = found.Where(b => b.Id == id && b.Alive).ToArray();
                        if (matches.Length == 1) {
                            pending.Remove(id);
                            Dock(matches[0]);
                        } else if (pending.ContainsKey(id) && pending[id] <= DateTime.UtcNow) {
                            pending.Remove(id);
                            if (!starting.Remove(id)) {
                                MessageBox.Show("没有找到唯一的环境窗口。请确认使用默认目录，每个环境只保留一个主窗口，再点「合并到工作台」。", "AliasMode · 单窗口");
                            }
                        }
                    }
                } catch (Exception ex) {
                    pending.Clear();
                    MessageBox.Show(ex.Message, "AliasMode · 单窗口");
                }
            }
            if (pending.Count > 0) scan = Task.Run(() => Browser.Find(Program.Runtime, profiles));
        }

        private void Dock(Browser b) {
            if (desk == null) {
                desk = new Desk(new List<Browser> { b });
                desk.FormClosed += delegate {
                    desk = null;
                    starting.Clear();
                    pending.Clear();
                };
                desk.Show();
            } else {
                desk.Append(b);
            }
        }

        protected override void Dispose(bool disposing) {
            if (disposing) timer.Dispose();
            base.Dispose(disposing);
        }
    }
}
