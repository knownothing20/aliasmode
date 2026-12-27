// Integration test only. Never compiled into the workbench.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Threading;
using System.Windows.Forms;

namespace AliasMode.Workbench {
    internal static class Smoke {
        [DllImport("user32")] static extern bool PostMessage(IntPtr hwnd, int msg, IntPtr w, IntPtr l);
        [DllImport("kernel32")] static extern uint GetCurrentThreadId();
        [DllImport("kernel32", CharSet=CharSet.Unicode)] static extern bool QueryFullProcessImageName(
            Microsoft.Win32.SafeHandles.SafeProcessHandle process, uint flags, System.Text.StringBuilder path, ref int length);
        [DllImport("user32")] static extern IntPtr GetThreadDesktop(uint thread);
        [DllImport("user32", CharSet=CharSet.Unicode)] static extern bool GetUserObjectInformation(
            IntPtr handle, int index, System.Text.StringBuilder name, int size, out int needed);

        static void CheckDesktop() {
            string expected = Environment.GetEnvironmentVariable("AM_TEST_DESKTOP");
            if (String.IsNullOrEmpty(expected)) return;
            int needed;
            var name = new System.Text.StringBuilder(256);
            Require(GetUserObjectInformation(GetThreadDesktop(GetCurrentThreadId()), 2, name, 512, out needed)
                && name.ToString() == expected && expected.StartsWith("AliasModeTest_"), "Wrong desktop for isolated run");
        }

        [DllImport("user32", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, System.Text.StringBuilder s, int len);
        [DllImport("user32")] static extern bool SetKeyboardState(byte[] state);
        [DllImport("user32")] static extern bool GetKeyboardState(byte[] state);
        static string InputUrl() {
            if (String.IsNullOrEmpty(Environment.GetEnvironmentVariable("AM_TEST_DESKTOP"))) return "about:blank";
            // Handle shortcuts in the fixture, never touching the interactive
            // desktop's clipboard. Only report results from these disposable tabs.
            string html = "<meta charset=utf-8><style>body{margin:0}textarea{width:100%;height:100%}</style><textarea id=t autofocus></textarea>" +
                "<script>let keys='',buffer='';function report(){document.title='probe-'+Number(document.hasFocus())+'-'+Number(document.activeElement===t)+'-'+t.value+'-'+keys+'-'+t.value.split('b').length+'end'}" +
                "onkeydown=e=>{if(e.ctrlKey&&[67,86].includes(e.keyCode)){e.preventDefault();keys+=e.keyCode;if(e.keyCode===67)buffer=t.value;if(e.keyCode===86)t.value+=buffer}report()};" +
                "const update=report;report=()=>{update();if(t.value&&t.selectionEnd-t.selectionStart===t.value.length)document.title+='-selected'};" +
                "onfocus=onblur=t.oninput=t.onselect=report;setInterval(report,80);report()</script>";
            return "data:text/html;base64," + Convert.ToBase64String(System.Text.Encoding.UTF8.GetBytes(html));
        }
        static string ReadTitle(IntPtr h) {
            var s = new System.Text.StringBuilder(250);
            GetWindowText(h, s, s.Capacity);
            return s.ToString();
        }
        static void WaitForTitle(IntPtr h, string value) {
            var timer = Stopwatch.StartNew();
            do {
                Pump(60);
                if (ReadTitle(h).Contains(value)) return;
            } while (timer.ElapsedMilliseconds < 2500);
            throw new InvalidOperationException("Expected " + value + ", got " + ReadTitle(h));
        }
        static void Key(IntPtr dest, int key, int scan) {
            int flags = (scan << 16) | 1;
            Require(Native.PostMessageW(dest, 0x100, new IntPtr(key), new IntPtr(flags)) &&
                Native.PostMessageW(dest, 0x101, new IntPtr(key), new IntPtr(flags | unchecked((int)0xC0000000))), "Test key delivery failed");
        }
        static void Probe(Browser browser) {
            if (String.IsNullOrEmpty(Environment.GetEnvironmentVariable("AM_TEST_DESKTOP"))) return;
            var h = browser.Window;
            ClickInput(browser);
            WaitForTitle(h, "probe-1-1--");
            var dest = Native.GetFocus();
            Require(dest == h || Native.IsChild(h,dest), "Test input not focused");
            Key(dest,65,0x1e);
            WaitForTitle(h,"probe-1-1-a-");
            Native.PostMessageW(dest, 0x102, new IntPtr('文'), new IntPtr(1));
            WaitForTitle(h,"probe-1-1-a文-");
            byte[] old = new byte[256];
            Require(GetKeyboardState(old), "No test keyboard state");
            byte[] held = new byte[256];
            held[17]=held[162]=128;
            try {
                Require(SetKeyboardState(held), "Cannot set isolated test modifiers");
                Key(dest,67,0x2e);
                WaitForTitle(h,"a文-67");
                Key(dest,86,0x2f);
                WaitForTitle(h,"probe-1-1-a文a文-6786");
            } finally { SetKeyboardState(old); }
            Console.WriteLine("PASS {0} typed Latin + Unicode, page-local Ctrl+C and Ctrl+V", browser.Id);
        }
        static void ClickInput(Browser browser) {
            var h = browser.Window;
            var xy = new IntPtr(350*65536+311);
            // A posted mouse event does not activate a top-level window.
            // Use native activation for the simulated click into a second pane.
            Require(browser.CanReceiveInput, "Test attempted input in a hidden pane");
            if (Native.GetActiveWindow() != h) Native.SetActiveWindow(h);
            Native.PostMessageW(h,0x201,new IntPtr(1),xy);
            Native.PostMessageW(h,0x202,IntPtr.Zero,xy);
            Pump(200);
        }
        static void ProbeReturn(Browser browser, int count = 1) {
            Require(browser.HasInputFocus, String.Format("Wrong target for {0}, focused={1} want={2} active={3} desk={4}",
                browser.Id, Native.GetFocus(), browser.Window, Native.GetActiveWindow(), Native.GetWindow(browser.Window,4)));
            Key(Native.GetFocus(),66,0x30);
            WaitForTitle(browser.Window,"-" + (count+1) + "end");
        }
        [StructLayout(LayoutKind.Sequential)]
        struct ThreadInfo {
            internal int size, flags;
            internal IntPtr active, focus, capture, menu, move, caret;
            internal Native.Rect rect;
        }
        [DllImport("user32")] static extern bool GetGUIThreadInfo(uint id, ref ThreadInfo info);
        static IntPtr InputTarget(IntPtr h) {
            int pid;
            uint thread = Native.GetWindowThreadProcessId(h,out pid);
            var info = new ThreadInfo { size = Marshal.SizeOf(typeof(ThreadInfo)) };
            Require(thread != 0 && Native.IsWindowVisible(h) && GetGUIThreadInfo(thread,ref info) && info.active == h &&
                (info.focus == h || Native.IsChild(h,info.focus)), "Chrome is not the OS active input target");
            return info.focus;
        }
        static void CheckManagedActivation(Process app, Process engine) {
            if (String.IsNullOrEmpty(Environment.GetEnvironmentVariable("AM_TEST_DESKTOP"))) return;
            Pump(400);
            IntPtr h = IntPtr.Zero;
            Native.EnumWindows(delegate(IntPtr candidate,IntPtr unused) {
                int pid;
                Native.GetWindowThreadProcessId(candidate,out pid);
                if (pid == engine.Id && Native.GetWindow(candidate,4) == app.MainWindowHandle && Native.IsWindowVisible(candidate))
                    h = candidate;
                return true;
            },IntPtr.Zero);
            Require(h != IntPtr.Zero, "Missing initially selected browser");
            InputTarget(h);
            Console.WriteLine("PASS OS activation and keyboard target at managed startup");
        }
        static void Ctrl(IntPtr h, int key, int scan) {
            var old = new byte[256];
            Require(GetKeyboardState(old), "Missing test keyboard state");
            var held = new byte[256];
            held[17] = held[162] = 128;
            try {
                Require(SetKeyboardState(held), "Missing test modifier");
                Key(InputTarget(h),key,scan);
                WaitForTitle(h,key == 65 ? "-selected" : "probe-0-");
            } finally { SetKeyboardState(old); }
        }
        static void ProbeOmnibox(Browser browser) {
            if (String.IsNullOrEmpty(Environment.GetEnvironmentVariable("AM_TEST_DESKTOP"))) return;
            IntPtr h = browser.Window;
            InputTarget(h);
            ClickInput(browser);
            WaitForTitle(h,"probe-1-1-");
            Ctrl(h,65,0x1e); // Native select all in the textarea.
            Key(InputTarget(h),90,0x2c);
            WaitForTitle(h,"probe-1-1-z-");
            Ctrl(h,76,0x26); // Ctrl+L must reach Chromium, not the workbench.
            WaitForTitle(h,"probe-0-");
            foreach (char c in "data:text/html,<title>address-entered</title>")
                Require(Native.PostMessageW(InputTarget(h),0x102,new IntPtr(c),new IntPtr(1)), "Omnibox character failed");
            Pump(210);
            Key(InputTarget(h),13,0x1c);
            WaitForTitle(h,"address-entered");
            Console.WriteLine("PASS {0} native Ctrl+A, Ctrl+L, address input and local navigation",browser.Id);
        }
        static Process StartHost(string profiles) {
            return Process.Start(new ProcessStartInfo(Application.ExecutablePath, "--test-pipe \"" + profiles + "\"") {
                UseShellExecute = false, RedirectStandardInput = true, CreateNoWindow = true
            });
        }

        static Process Launch(string flags) {
            var bun = Environment.GetEnvironmentVariable("AM_TEST_BUN");
            if (String.IsNullOrEmpty(bun))
                return Process.Start(new ProcessStartInfo(Program.Runtime, flags) { UseShellExecute = false });
            // Exercise the same Bun spawner as the desktop sidecar. Restrict this
            // to the test runner's isolated data directory and pinned executable.
            string code = "import {defaultSpawn} from './launcher.ts';" +
                "console.log(defaultSpawn(Bun.argv[1],Bun.argv.slice(2),undefined,true).pid)";
            string command = "-e \"" + code + "\" -- \"" + Program.Runtime + "\" --aliasmode-workbench-start-hidden " + flags;
            using (var wrapper = Process.Start(new ProcessStartInfo(bun, command) {
                UseShellExecute = false, RedirectStandardOutput = true, CreateNoWindow = true
            })) {
                int pid;
                Require(Int32.TryParse(wrapper.StandardOutput.ReadLine(), out pid), "Bun launch failed");
                var process = Process.GetProcessById(pid);
                // The PID is returned before the Windows loader has populated
                // MainModule. Query the process image directly instead.
                int length = 32768;
                var path = new System.Text.StringBuilder(length);
                using (var handle = Native.OpenProcess(0x1000, false, pid))
                    Require(!handle.IsInvalid && QueryFullProcessImageName(handle, 0, path, ref length) &&
                        String.Equals(path.ToString(), Program.Runtime, StringComparison.OrdinalIgnoreCase),
                        "Unexpected browser executable");
                return process;
            }
        }

        static void CheckCancelledClose() {
            using (var window = new Form())
            using (var loading = new Desk(new List<Browser>(), 2)) {
                loading.Show();
                window.Show();
                var pane = new Browser(window.Handle, Process.GetCurrentProcess().Id, "pending", "Pending");
                loading.Append(pane);
                Require(PostMessage(loading.Handle, 0x0010, IntPtr.Zero, IntPtr.Zero), "Loading close failed");
                Pump(160);
                Require(!loading.IsDisposed && pane.Attached && !Native.IsWindowVisible(pane.Window),
                    "Early close detached an unfinished pane");
                loading.FinishStartup();
                Pump(550);
                Require(loading.IsDisposed && !pane.Alive, "Deferred close was lost");
                Console.WriteLine("PASS early close waits for startup and closes normally");
            }
            // A controlled stand-in for a Chromium beforeunload refusal. Do
            // not click through any real site's confirmation prompt.
            using (var first = new Form())
            using (var second = new Form())
            using (var separate = new Form()) {
                first.Show();
                second.Show();
                separate.Show();
                int pid = Process.GetCurrentProcess().Id;
                var a = new Browser(first.Handle, pid, "first", "First");
                var b = new Browser(second.Handle, pid, "second", "Second");
                var c = new Browser(separate.Handle, pid, "other", "Other");
                int attempts = 0;
                second.FormClosing += delegate(object sender, FormClosingEventArgs args) {
                    args.Cancel = ++attempts == 1;
                };
                using (var desk = new Desk(new List<Browser> { a, b, c })) {
                    desk.Show();
                    Pump(140);
                    desk.SelectLayout(2, 1);
                    desk.DetachActive();
                    desk.SelectLayout(0, 1);
                    Require(PostMessage(desk.Handle, 0x112, new IntPtr(0xF060), IntPtr.Zero), "SC_CLOSE failed");
                    Pump(950);
                    Require(!a.Alive && b.Alive && b.Attached && Native.IsWindowVisible(b.Window)
                        && attempts == 1 && !desk.IsDisposed, "Cancelled browser was lost, hidden or retried");
                    Require(c.Alive && !c.Attached && Native.GetParent(c.Window) == IntPtr.Zero, "Detached window was closed");
                    desk.Close();
                    Pump(350);
                    Require(attempts == 2 && !b.Alive && desk.IsDisposed && c.Alive, "Explicit close retry failed");
                }
            }
            Console.WriteLine("PASS cancelled close remains visible, no forced retry, detached browser untouched");
        }

        static void ClickTabs(Desk desk, List<Browser> browsers) {
            int clicks = 0;
            foreach (var tab in desk.bar.Controls.OfType<StripButton>().Take(3))
                tab.Click += delegate { clicks++; };
            int count = 0;
            foreach (var i in new[] { 1, 2, 0, 2, 1, 0 }) {
                var button = (StripButton)desk.bar.Controls[i];
                var xy = new IntPtr((button.Height / 2 << 16) | (button.Width / 2));
                // Model activation followed by a delayed release over RDP. Do not
                // reposition the pointer, use SendInput, or call SelectLayout.
                Native.SetActiveWindow(desk.Handle);
                Require(PostMessage(button.Handle, 0x201, new IntPtr(1), xy), "Tab press failed");
                Pump(145);
                Require(button.Chosen && browsers[i].CanReceiveInput, "Tab did not switch on press #" + (i+1));
                Require(PostMessage(button.Handle, 0x202, IntPtr.Zero, xy), "Tab release failed");
                Pump(160);
                Require(clicks == ++count && button.Chosen && browsers[i].HasInputFocus &&
                    browsers.Count(b => Native.IsWindowVisible(b.Window)) == 1, "Lost, duplicate or unfocused selection #" + (i+1));
            }
            Console.WriteLine("PASS 6 delayed press/release cycles on actual environment buttons; one selection and one focused browser each");
        }

        static void CheckDocked(Process app, List<Process> engines, int expected, bool staged = false) {
            var wait = Stopwatch.StartNew();
            int total = 0, shown = 0;
            do {
                Pump(100);
                Require(!app.HasExited, "Managed workbench exited");
                app.Refresh();
                var host = app.MainWindowHandle;
                if (staged) {
                    if (host == IntPtr.Zero) continue;
                    Require(app.MainWindowTitle.Contains("正在启动"), "Workbench revealed an incomplete group");
                }
                if (host == IntPtr.Zero) continue;
                var group = new HashSet<int>();
                int visible = 0, excluded = 0;
                Native.EnumWindows(delegate(IntPtr h, IntPtr unused) {
                    int pid;
                    Native.GetWindowThreadProcessId(h, out pid);
                    if (Native.GetWindow(h, 4) == host && engines.Any(p => p.Id == pid)) {
                        group.Add(pid);
                        if (ExcludedFromTaskbar(h)) excluded++;
                        if (Native.IsWindowVisible(h)) visible++;
                    }
                    return true;
                }, IntPtr.Zero);
                total = group.Count; shown = visible;
                if (group.Count == expected && visible == (staged ? 0 : 1) && excluded == expected) return;
            } while (wait.Elapsed.TotalSeconds < 12);
            throw new InvalidOperationException("Expected " + expected + " engines, found " + total + ", visible " + shown);
        }

        static bool ExcludedFromTaskbar(IntPtr h) {
            int style = Native.GetWindowLongW(h, -20);
            return (style & (Native.AppWindow | Native.ToolWindow)) == Native.ToolWindow;
        }

        static void ObserveLaunch(Process host, List<Process> engines, string profiles, bool registered = false) {
            var engine = engines.Last();
            bool hidden = !String.IsNullOrEmpty(Environment.GetEnvironmentVariable("AM_TEST_BUN"));
            bool surfaced = false;
            var firstShow = new Dictionary<IntPtr, uint>();
            var firstHide = new Dictionary<IntPtr, uint>();
            Native.WindowEvent observe = delegate(IntPtr unused, uint kind, IntPtr hwnd, int obj, int child, uint thread, uint time) {
                if (obj != 0 || child != 0) return;
                if (kind == 0x8002 && Native.GetParent(hwnd) == IntPtr.Zero && Native.GetWindow(hwnd, 4) == IntPtr.Zero) {
                    var type = new System.Text.StringBuilder(128);
                    Native.GetClassName(hwnd, type, type.Capacity);
                    if (type.ToString() == "Chrome_WidgetWin_1") surfaced = true;
                }
                var records = kind == 0x8002 ? firstShow : firstHide;
                if (!records.ContainsKey(hwnd)) records[hwnd] = time;
            };
            var hook = Native.SetWinEventHook(0x8002, 0x8003, IntPtr.Zero, observe, (uint)engine.Id, 0, 0);
            try {
                Require(hook != IntPtr.Zero, "Cannot observe startup");
                if (engines.Count == 1 && !registered) {
                    if (hidden) {
                        var wait = Stopwatch.StartNew();
                        Browser.Engine starting = null;
                        while (starting == null && wait.ElapsedMilliseconds < 6000) {
                            starting = Browser.Discover(Program.Runtime, profiles).SingleOrDefault(e => e.Pid == engine.Id);
                            if (starting == null) Pump(25);
                        }
                        Require(starting != null && starting.StartHidden, "Hidden engine not found in time");
                        Browser waiting = null;
                        using (var guard = new Browser.StartupGuard(starting)) {
                            while (waiting == null && wait.ElapsedMilliseconds < 6000) {
                                Pump(25);
                                waiting = Browser.WindowsFor(new[] { starting }).SingleOrDefault();
                            }
                            Require(waiting != null, "No hidden top-level window to test");
                            Pump(1000);
                            Require(ExcludedFromTaskbar(waiting.Window), "Startup window was eligible for the taskbar");
                            Require(!surfaced && !Native.IsWindowVisible(waiting.Window) &&
                                Native.GetParent(waiting.Window) == IntPtr.Zero, "Visible before delayed workbench registration");
                        }
                        Require(!ExcludedFromTaskbar(waiting.Window), "Cancelled startup did not release the taskbar guard");
                        Console.WriteLine("PASS pre-dock taskbar exclusion for one second and cancellation cleanup");
                    }
                    host.StandardInput.WriteLine("open test0 test1 test2");
                }
                CheckDocked(host, engines, engines.Count, true);
                if (hidden) {
                    Require(!surfaced, "A standalone Chromium window became visible");
                    Console.WriteLine("PASS hidden launch {0}, no standalone window show event", engines.Count);
                }
                Native.EnumWindows(delegate(IntPtr h, IntPtr unused) {
                    int pid;
                    Native.GetWindowThreadProcessId(h, out pid);
                    uint start, end;
                    if (pid == engine.Id && Native.GetWindow(h,4) == host.MainWindowHandle &&
                        firstShow.TryGetValue(h, out start) && firstHide.TryGetValue(h, out end) && end >= start)
                        Console.WriteLine("Window {0} initial show-to-hide interval: {1} ms", engines.Count, end - start);
                    return true;
                }, IntPtr.Zero);
            } finally {
                if (hook != IntPtr.Zero) Native.UnhookWinEvent(hook);
                GC.KeepAlive(observe);
            }
        }
        static void Preview(Desk desk, string path) {
            using (var image = new System.Drawing.Bitmap(desk.bar.Width, desk.bar.Height)) {
                desk.bar.DrawToBitmap(image, desk.bar.ClientRectangle);
                image.Save(path, System.Drawing.Imaging.ImageFormat.Png);
            }
        }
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
        static void TryDisplace(Browser b) {
            var expected = Bounds(b);
            Require(Native.SetWindowPos(b.Window, IntPtr.Zero, 87, 61,
                expected.Right - expected.Left - 70, expected.Bottom - expected.Top - 40, 0x14), "Cannot simulate drag");
            Pump(220);
            Require(Bounds(b).Equals(expected), "Embedded window moved or resized");
        }
        [STAThread]
        static int Main(string[] args) {
            var processes = new List<Process>();
            Desk desk = null;
            Process app = null;
            try {
                CheckDesktop();
                Application.EnableVisualStyles();
                if (args.Length == 2 && args[0] == "--test-pipe") {
                    using (var context = new Managed(args[1], Console.In)) Application.Run(context);
                    return 0;
                }
                bool clicksOnly = args.Length == 2 && args[1] == "--click-test";
                Require((args.Length == 1 || clicksOnly) && Directory.Exists(args[0]), "Provide a test workspace");
                if (clicksOnly) Require(!String.IsNullOrEmpty(Environment.GetEnvironmentVariable("AM_TEST_DESKTOP")) &&
                    !String.IsNullOrEmpty(Environment.GetEnvironmentVariable("AM_TEST_BUN")), "Requires isolated desktop and hidden Chromium");
                if (clicksOnly) {
                    var log = new StreamWriter(Path.Combine(args[0], "click-test.log"), false) { AutoFlush = true };
                    Console.SetOut(log);
                    Console.SetError(log);
                }
                CheckCancelledClose();
                string profiles = Path.Combine(Path.GetFullPath(args[0]), Guid.NewGuid().ToString("N"), "profiles");
                Directory.CreateDirectory(profiles);
                using (var sha = SHA256.Create())
                using (var stream = File.OpenRead(Program.Runtime))
                    Require(BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "").ToLowerInvariant()
                        == RuntimePin.Sha256, "Unexpected AliasMode Chromium executable");
                app = StartHost(profiles);
                IntPtr loadingHost = IntPtr.Zero;
                if (clicksOnly) {
                    app.StandardInput.WriteLine("open test0 test1 test2");
                    var coldStart = Stopwatch.StartNew();
                    do { Pump(25); app.Refresh(); } while (app.MainWindowHandle == IntPtr.Zero && coldStart.ElapsedMilliseconds < 3000);
                    Require(app.MainWindowHandle != IntPtr.Zero, "No early progress window");
                    WaitForTitle(app.MainWindowHandle, "0/3");
                    Console.WriteLine("PASS cold progress 0/3 at {0} ms before browser launch", coldStart.ElapsedMilliseconds);
                    app.StandardInput.WriteLine("cancel test0 test1 test2");
                    Pump(750);
                    app.Refresh();
                    Require(app.MainWindowHandle == IntPtr.Zero, "Cancelled batch left a loading host");
                    app.StandardInput.WriteLine("open test0 test1 test2");
                    Pump(8100);
                    app.Refresh();
                    loadingHost = app.MainWindowHandle;
                    Require(loadingHost != IntPtr.Zero, "No progress after delayed launch");
                }
                var launchFlags = new Dictionary<int, string>();
                for (int i = 0; i < 3; i++) {
                    string flags = "\"--user-data-dir=" + Path.Combine(profiles, "test" + i)
                        + "\" \"--aliasmode-window-label=" + new[] { "个人空间", "Studio", "研究笔记" }[i] + " · #" + (i+1) + " —\" --no-first-run --no-default-browser-check"
                        + " --disable-background-networking --disable-sync --disable-background-mode --disable-component-update --disable-extensions --log-level=3"
                        + " --proxy-server=http://127.0.0.1:1 \"--host-resolver-rules=MAP * ~NOTFOUND\" --window-size=830,590 " + InputUrl();
                    if (i == 0) flags = "--restore-last-session " + flags;
                    var browser = Launch(flags);
                    processes.Add(browser);
                    launchFlags[browser.Id] = flags;
                    ObserveLaunch(app, processes, profiles, clicksOnly);
                    app.StandardInput.WriteLine("ready test" + i);
                    if (clicksOnly && i < 2) WaitForTitle(loadingHost, (i+1) + "/3");
                }
                CheckDocked(app, processes, 3);
                app.Refresh();
                if (clicksOnly) Require(app.MainWindowHandle == loadingHost, "Loading host was replaced");
                Require(app.MainWindowTitle.Contains("#1"), "Batch launch switched away from first profile");
                CheckManagedActivation(app,processes[0]);
                Console.WriteLine("PASS one progress host, hidden panes until all three ready, then one visible pane");
                app.StandardInput.Close();
                Require(app.WaitForExit(5000) && app.ExitCode == 0, "Manager exit failed");
                Require(Browser.Find(Program.Runtime, profiles).Count == 3, "Manager exit should restore windows");
                if (clicksOnly) {
                    var group = Browser.Find(Program.Runtime, profiles).OrderBy(b => b.Id).ToList();
                    desk = new Desk(group);
                    desk.Show();
                    Pump(400);
                    ClickTabs(desk, group);
                    desk.ReleaseAll();
                    Pump(300);
                    Require(group.All(b => !b.Attached && Native.IsWindowVisible(b.Window) && !ExcludedFromTaskbar(b.Window)),
                        "Detach did not restore browser windows");
                    Console.WriteLine("PASS detached all test windows");
                    return 0;
                }
                app.Dispose();
                app = StartHost(profiles);
                app.StandardInput.WriteLine("open test0 test1 test2");
                CheckDocked(app, processes, 3, true);
                app.StandardInput.Close();
                Require(app.WaitForExit(5000) && app.ExitCode == 0, "Manager exit while staging failed");
                var released = Browser.Find(Program.Runtime, profiles);
                Require(released.Count == 3 && released.All(b => Native.IsWindowVisible(b.Window)
                    && !ExcludedFromTaskbar(b.Window)), "Staged browser stayed hidden after shutdown");
                Console.WriteLine("PASS shutdown during staged startup restores all three windows");
                app.Dispose();
                app = StartHost(profiles);
                app.StandardInput.WriteLine("open test0 test1 test2");
                app.StandardInput.WriteLine("cancel test2");
                app.StandardInput.WriteLine("ready test0 test1");
                CheckDocked(app, processes, 2);
                app.StandardInput.WriteLine("show test0 test1 test2");
                CheckDocked(app, processes, 3);
                app.StandardInput.Close();
                Require(app.WaitForExit(5000) && app.ExitCode == 0, "Manager exit did not release workbench");
                Console.WriteLine("PASS bulk open, cancellation, regroup, restore on manager exit");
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
                var exStyles = windows.Select(b => Native.GetWindowLongW(b.Window, -20)).ToArray();
                var before = windows.Select(Bounds).ToArray();
                Console.WriteLine("PASS isolated AliasMode Chromium discovery");
                desk = new Desk(windows);
                desk.Show();
                Pump(500);
                Preview(desk, Path.Combine(args[0], "workbench.png"));
                int originalWidth = desk.Width;
                desk.Width = 860;
                Pump(170);
                Preview(desk, Path.Combine(args[0], "compact.png"));
                desk.Width = originalWidth;
                Pump(170);
                for (int i = 0; i < 3; i++) {
                    desk.SelectLayout(i, 1);
                    Pump(150);
                    Require(windows[i].HasInputFocus, String.Format("Profile {0} did not activate: host {1}, active {2} focus {3} expected {4}", i,desk.Handle,Native.GetActiveWindow(),Native.GetFocus(),windows[i].Window));
                    Probe(windows[i]);
                    for (int j = 0; j < 3; j++) {
                        Require(Native.GetWindow(windows[j].Window,4) == desk.Handle &&
                            (Native.GetWindowLongW(windows[j].Window,-16) & 0x40000000) == 0, "Expected an owned, non-child Chromium");
                        Require(ExcludedFromTaskbar(windows[j].Window), "Docked browser can publish a taskbar button");
                        Require(Native.IsWindowVisible(windows[j].Window) == (i == j), "Wrong tab visible");
                    }
                }
                Console.WriteLine("PASS native activation and switching through 3 owned browsers");
                if (!String.IsNullOrEmpty(Environment.GetEnvironmentVariable("AM_TEST_DESKTOP"))) {
                    using (var other = new Form()) {
                        other.Show();
                        Pump(250);
                        desk.Activate();
                        Pump(450);
                        ProbeReturn(windows[2]);
                    }
                    desk.SelectLayout(0,2);
                    Pump(350);
                    ClickInput(windows[1]);
                    ProbeReturn(windows[1]);
                    using (var other = new Form()) {
                        other.Show();
                        Pump(220);
                        desk.Activate();
                        Pump(350);
                        ProbeReturn(windows[1], 2);
                    }
                    Console.WriteLine("PASS typing after host reactivation and pane change");
                    desk.SelectLayout(2,1);
                    Pump(300);
                }
                var inactive = windows[0].Window;
                Native.Style(inactive, -20, (Native.GetWindowLongW(inactive, -20) & ~Native.ToolWindow) | Native.AppWindow);
                Pump(780);
                Require(ExcludedFromTaskbar(inactive) && !Native.IsWindowVisible(inactive), "Inactive browser regained a taskbar entry");
                Console.WriteLine("PASS taskbar exclusion after frame style reset");
                desk.SelectLayout(0, 1);
                Pump(180);
                Require(windows.All(w => w.Owned), "Missing window owner");
                Native.ShowWindow(windows[1].Window, 4);
                TryDisplace(windows[0]);
                Require(!Native.IsWindowVisible(windows[1].Window), "Inactive browser exposed");
                if (Environment.GetEnvironmentVariable("ALIASMODE_WORKBENCH_DRAG_TEST") == "1") {
                    var expected = Bounds(windows[0]);
                    Console.WriteLine("DRAG READY");
                    Pump(45000);
                    Require(Bounds(windows[0]).Equals(expected) && windows.Count(w => Native.IsWindowVisible(w.Window)) == 1,
                        "Title drag changed single view");
                }
                Console.WriteLine("PASS fixed single view, hidden browser cannot surface");
                var start = desk.Location;
                var anchor = Bounds(windows[0]);
                desk.Left += 25;
                desk.Top += 18;
                Pump(200);
                Require(Bounds(windows[0]).Left == anchor.Left + desk.Left - start.X &&
                    Bounds(windows[0]).Top == anchor.Top + desk.Top - start.Y, "Pane lost owner during move");
                desk.Location = start;
                desk.WindowState = FormWindowState.Minimized;
                Pump(240);
                Require(!windows.Any(w => Native.IsWindowVisible(w.Window)), "Pane survived minimization");
                desk.WindowState = FormWindowState.Normal;
                desk.Activate();
                Pump(350);
                Require(windows[0].CanReceiveInput && windows[0].HasInputFocus, "No keyboard after restore");
                Console.WriteLine("PASS host move, minimize and restore");
                desk.SelectLayout(0, 2);
                Pump(180);
                TryDisplace(windows[1]);
                Require(Bounds(windows[0]).Right <= Bounds(windows[1]).Left && !Native.IsWindowVisible(windows[2].Window), "Split overlap");
                desk.SelectLayout(0, 4);
                Pump(180);
                TryDisplace(windows[2]);
                Require(windows.All(b => Native.IsWindowVisible(b.Window)) && Bounds(windows[0]).Bottom <= Bounds(windows[2]).Top, "Grid overlap");
                desk.Width -= 90;
                Pump(180);
                Require(Bounds(windows[0]).Right <= Bounds(windows[1]).Left, "Resize overlap");
                Console.WriteLine("PASS split, grid and resize");
                desk.SelectLayout(1, 1);
                desk.DetachActive();
                Pump(200);
                Require(Native.GetParent(windows[1].Window) == IntPtr.Zero && windows[0].Attached && windows[2].Attached,
                    "Individual detach failed");
                desk.Append(windows[1]);
                Pump(200);
                Require(windows[1].Owned && Native.GetWindow(windows[1].Window,4) == desk.Handle, "Rejoin failed");
                if (!String.IsNullOrEmpty(Environment.GetEnvironmentVariable("AM_TEST_DESKTOP"))) {
                    ClickInput(windows[1]);
                    ProbeReturn(windows[1], 3);
                    Console.WriteLine("PASS typing after detach and rejoin");
                }
                Console.WriteLine("PASS individual detach and rejoin");
                for (int i = 0; i < 3; i++) {
                    // A rejoined profile is appended, so original indexes are stale.
                    Require(desk.ActivateProfile(windows[i].Id), "Could not select profile for address input");
                    Pump(230);
                    ProbeOmnibox(windows[i]);
                }
                desk.ReleaseAll();
                Pump(300);
                for (int i = 0; i < 3; i++) {
                    Browser w = windows[i];
                    Require(w.Alive && Native.GetParent(w.Window) == IntPtr.Zero && Native.IsWindowVisible(w.Window),
                        String.Format("Window {0}: alive {1}, parent {2}, visible {3}, attached {4}, style {5:X}, before {6:X}",
                            i, w.Alive, Native.GetParent(w.Window), Native.IsWindowVisible(w.Window), w.Attached, Native.GetWindowLongW(w.Window, -16), styles[i]));
                    Require(Native.GetWindowLongW(w.Window, -16) == styles[i], "Style not restored");
                    Require(Native.GetWindowLongW(w.Window, -20) == exStyles[i], "Taskbar styles not restored");
                    Require(Bounds(w).Equals(before[i]), "Placement not restored");
                }
                Console.WriteLine("PASS original HWND, styles, geometry and visibility restored");
                Native.ShowWindow(windows[0].Window, 3);
                Native.ShowWindow(windows[1].Window, 6);
                Pump(300);
                Require((Native.GetWindowLongW(windows[1].Window, -16) & 0x20000000) != 0, "Test window did not minimize before attaching");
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
                desk.ReleaseAll();
                Pump(200);
                Require((Native.GetWindowLongW(windows[0].Window, -16) & 0x01000000) != 0, "Maximize state lost");
                Require((Native.GetWindowLongW(windows[1].Window, -16) & 0x20000000) != 0, "Minimize state lost");
                Console.WriteLine("PASS independent process exit, maximized and minimized state restoration");
                var replacement = Launch(launchFlags[closing.Id]);
                processes.Add(replacement);
                app.Dispose();
                app = StartHost(profiles);
                app.StandardInput.WriteLine("show " + String.Join(" ", windows.Select(b => b.Id)));
                CheckDocked(app, processes, 3);
                Require(PostMessage(app.MainWindowHandle, 0x10, IntPtr.Zero, IntPtr.Zero), "Close host failed");
                var timeout = Stopwatch.StartNew();
                do {
                    Pump(100);
                    app.Refresh();
                } while ((app.MainWindowHandle != IntPtr.Zero || processes.Any(p => !p.HasExited)) && timeout.ElapsedMilliseconds < 9000);
                if (app.MainWindowHandle != IntPtr.Zero || processes.Any(p => !p.HasExited)) {
                    Console.WriteLine("Host {0}, surviving processes {1}, detached {2}", app.MainWindowHandle,
                        processes.Count(p => !p.HasExited), Browser.Find(Program.Runtime, profiles).Count);
                    foreach (var b in windows) Console.WriteLine("HWND {0} alive={1} parent={2} style={3:X} visible={4}",
                        b.Window, b.Alive, Native.GetParent(b.Window), Native.GetWindowLongW(b.Window, -16), Native.IsWindowVisible(b.Window));
                    throw new InvalidOperationException("X did not close visible and hidden browsers");
                }
                Console.WriteLine("PASS X closed grouped Chromium windows without detaching them");
                return 0;
            } catch (Exception ex) {
                Console.Error.WriteLine(ex);
                return 1;
            } finally {
                if (app != null && !app.HasExited) {
                    app.StandardInput.Close();
                    if (!app.WaitForExit(2500)) app.Kill();
                }
                if (desk != null && !desk.IsDisposed) desk.ReleaseAll();
                foreach (var p in processes) {
                    if (!p.HasExited) p.CloseMainWindow();
                    if (!p.WaitForExit(4000)) { p.Kill(); p.WaitForExit(3000); }
                    p.Dispose();
                }
            }
        }
    }
}
