// Integration test only. Never compiled into the workbench.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Threading;
using System.Windows.Forms;

namespace AliasMode.Workbench {
    internal static class Smoke {
        static void Require(bool ok, string detail) {
            if (!ok) throw new InvalidOperationException(detail);
        }
        static void Pump(int ms) {
            var timer = Stopwatch.StartNew();
            while (timer.ElapsedMilliseconds < ms) { Application.DoEvents(); Thread.Sleep(15); }
        }
        static Native.Rect Bounds(Browser b) {
            Native.Rect rect;
            Require(Native.GetWindowRect(b.Window, out rect), "Cannot read bounds");
            return rect;
        }
        [STAThread]
        static int Main(string[] args) {
            var processes = new List<Process>();
            Desk desk = null;
            try {
                Application.EnableVisualStyles();
                Require(args.Length == 1 && Directory.Exists(args[0]), "Provide a test workspace");
                string profiles = Path.Combine(Path.GetFullPath(args[0]), Guid.NewGuid().ToString("N"), "profiles");
                Directory.CreateDirectory(profiles);
                using (var sha = SHA256.Create())
                using (var stream = File.OpenRead(Program.Runtime))
                    Require(BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "").ToLowerInvariant()
                        == RuntimePin.Sha256, "Unexpected AliasMode Chromium executable");
                for (int i = 0; i < 3; i++) {
                    string flags = "\"--user-data-dir=" + Path.Combine(profiles, "test" + i)
                        + "\" \"--aliasmode-window-label=Test Profile " + i + " —\" --no-first-run --no-default-browser-check"
                        + " --disable-background-networking --disable-sync --disable-background-mode --disable-component-update --disable-extensions --log-level=3"
                        + " --proxy-server=http://127.0.0.1:1 \"--host-resolver-rules=MAP * ~NOTFOUND\" --window-size=830,590 about:blank";
                    processes.Add(Process.Start(new ProcessStartInfo(Program.Runtime, flags) { UseShellExecute = false }));
                }
                var wait = Stopwatch.StartNew();
                List<Browser> windows;
                do {
                    Pump(250);
                    windows = Browser.Find(Program.Runtime, profiles);
                } while (windows.Count != 3 && wait.Elapsed.TotalSeconds < 18);
                Require(windows.Count == 3 && windows.All(w => processes.Any(p => p.Id == w.Pid)), "Expected three isolated processes, got " + windows.Count);
                Require(windows.Select(b => b.Id).Distinct().Count() == 3, "Duplicate profile");
                Pump(750);
                var styles = windows.Select(b => Native.GetWindowLongW(b.Window, -16)).ToArray();
                var before = windows.Select(Bounds).ToArray();
                Console.WriteLine("PASS isolated AliasMode Chromium discovery");
                desk = new Desk(windows);
                desk.Show();
                Pump(500);
                for (int i = 0; i < 3; i++) {
                    desk.SelectLayout(i, 1);
                    Pump(150);
                    var focus = Native.GetFocus();
                    Require(focus == windows[i].Window || Native.IsChild(windows[i].Window, focus), "Keyboard focus missed the selected profile");
                    for (int j = 0; j < 3; j++) {
                        Require(Native.GetParent(windows[j].Window) == desk.Handle, "Parent mismatch");
                        Require(Native.IsWindowVisible(windows[j].Window) == (i == j), "Wrong tab visible");
                    }
                }
                Console.WriteLine("PASS reparent and switch through 3 tabs");
                desk.SelectLayout(0, 2);
                Pump(180);
                Require(Bounds(windows[0]).Right <= Bounds(windows[1]).Left && !Native.IsWindowVisible(windows[2].Window), "Split overlap");
                desk.SelectLayout(0, 4);
                Pump(180);
                Require(windows.All(b => Native.IsWindowVisible(b.Window)) && Bounds(windows[0]).Bottom <= Bounds(windows[2]).Top, "Grid overlap");
                desk.Width -= 90;
                Pump(180);
                Require(Bounds(windows[0]).Right <= Bounds(windows[1]).Left, "Resize overlap");
                Console.WriteLine("PASS split, grid and resize");
                desk.Close();
                Pump(300);
                for (int i = 0; i < 3; i++) {
                    Browser w = windows[i];
                    Require(w.Alive && Native.GetParent(w.Window) == IntPtr.Zero && Native.IsWindowVisible(w.Window),
                        String.Format("Window {0}: alive {1}, parent {2}, visible {3}, attached {4}, style {5:X}, before {6:X}",
                            i, w.Alive, Native.GetParent(w.Window), Native.IsWindowVisible(w.Window), w.Attached, Native.GetWindowLongW(w.Window, -16), styles[i]));
                    Require(Native.GetWindowLongW(w.Window, -16) == styles[i], "Style not restored");
                    Require(Bounds(w).Equals(before[i]), "Placement not restored");
                }
                Console.WriteLine("PASS original HWND, styles, geometry and visibility restored");
                Native.ShowWindow(windows[0].Window, 3);
                Native.ShowWindow(windows[1].Window, 6);
                Pump(300);
                desk = new Desk(windows);
                desk.Show();
                Pump(350);
                // A profile can exit independently of the others during a session.
                var closing = processes.Single(p => p.Id == windows[2].Pid);
                closing.Kill();
                closing.WaitForExit(2500);
                Pump(850);
                Require(!windows[2].Alive && windows[0].Attached && windows[1].Attached, "Unexpected close cascade");
                desk.SelectLayout(1, 1);
                desk.Close();
                Pump(200);
                Require((Native.GetWindowLongW(windows[0].Window, -16) & 0x01000000) != 0, "Maximize state lost");
                Require((Native.GetWindowLongW(windows[1].Window, -16) & 0x20000000) != 0, "Minimize state lost");
                Console.WriteLine("PASS independent process exit, maximized and minimized state restoration");
                return 0;
            } catch (Exception ex) {
                Console.Error.WriteLine(ex);
                return 1;
            } finally {
                if (desk != null && !desk.IsDisposed) desk.Close();
                foreach (var p in processes) {
                    if (!p.HasExited) p.CloseMainWindow();
                    if (!p.WaitForExit(4000)) { p.Kill(); p.WaitForExit(3000); }
                    p.Dispose();
                }
            }
        }
    }
}
