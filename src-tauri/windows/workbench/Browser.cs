// Windows workbench addition to the AliasMode fork. Apache-2.0.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Linq;
using System.Management;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;
using Microsoft.Win32.SafeHandles;

namespace AliasMode.Workbench {
    internal static class Native {
        internal const int AppWindow = 0x00040000, ToolWindow = 0x00000080;
        [ComImport, Guid("56FDF342-FD6D-11D0-958A-006097C9A090"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface ITaskbarList {
            [PreserveSig] int HrInit();
            [PreserveSig] int AddTab(IntPtr hwnd);
            [PreserveSig] int DeleteTab(IntPtr hwnd);
        }
        [ComImport, Guid("56FDF344-FD6D-11D0-958A-006097C9A090")]
        private class TaskbarList {}
        [DllImport("user32")] private static extern IntPtr GetShellWindow();
        [DllImport("dwmapi.dll")] internal static extern int DwmGetWindowAttribute(IntPtr hwnd, int attribute, out int value, int size);
        [DllImport("dwmapi.dll")] internal static extern int DwmSetWindowAttribute(IntPtr hwnd, int attribute, ref int value, int size);

        internal static void RemoveTaskButton(IntPtr window) {
            // A browser can register a button independently of its visibility.
            // Remove only this HWND's entry, never the host or a whole app group.
            if (GetShellWindow() == IntPtr.Zero) return;
            ITaskbarList list = null;
            try {
                list = (ITaskbarList)new TaskbarList();
                if (list.HrInit() >= 0) list.DeleteTab(window);
            } catch (COMException) {
                // Explorer may be restarting. The native styles still apply.
            } finally {
                if (list != null) Marshal.ReleaseComObject(list);
            }
        }
        [StructLayout(LayoutKind.Sequential)]
        internal struct Rect { public int Left, Top, Right, Bottom; }
        [StructLayout(LayoutKind.Sequential)]
        internal struct Placement {
            public int Size, Flags, Show, MinX, MinY, MaxX, MaxY;
            public Rect Normal;
        }
        internal delegate bool Visitor(IntPtr hwnd, IntPtr data);
        internal delegate void WindowEvent(IntPtr hook, uint kind, IntPtr hwnd, int obj, int child, uint thread, uint time);
        [DllImport("user32")] internal static extern IntPtr SetWinEventHook(uint min, uint max, IntPtr module, WindowEvent callback, uint process, uint thread, uint flags);
        [DllImport("user32")] internal static extern bool UnhookWinEvent(IntPtr hook);
        [DllImport("user32")] internal static extern bool PostMessageW(IntPtr hwnd, int message, IntPtr w, IntPtr l);
        [DllImport("user32")] internal static extern bool EnumWindows(Visitor visit, IntPtr data);
        [DllImport("user32")] internal static extern bool IsWindowVisible(IntPtr hwnd);
        [DllImport("user32")] internal static extern int GetWindowTextLengthW(IntPtr hwnd);
        [DllImport("user32")] internal static extern bool IsHungAppWindow(IntPtr hwnd);
        [DllImport("user32")] internal static extern IntPtr GetWindow(IntPtr hwnd, int cmd);
        [DllImport("user32")] internal static extern IntPtr GetParent(IntPtr hwnd);
        [DllImport("user32")] internal static extern IntPtr GetDesktopWindow();
        [DllImport("user32")] internal static extern uint GetWindowThreadProcessId(IntPtr hwnd, out int pid);
        [DllImport("user32", CharSet=CharSet.Unicode)] internal static extern int GetClassName(IntPtr hwnd, StringBuilder name, int length);
        [DllImport("user32", SetLastError=true)] internal static extern bool GetWindowPlacement(IntPtr hwnd, ref Placement placement);
        [DllImport("user32", SetLastError=true)] internal static extern bool SetWindowPlacement(IntPtr hwnd, ref Placement placement);
        [DllImport("user32", SetLastError=true)] internal static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
        [DllImport("user32", SetLastError=true)] internal static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int w, int h, uint flags);
        [DllImport("user32")] internal static extern bool ShowWindow(IntPtr hwnd, int cmd);
        [DllImport("user32")] internal static extern int GetWindowLongW(IntPtr hwnd, int index);
        [DllImport("user32", SetLastError=true)] static extern int SetWindowLongW(IntPtr hwnd, int index, int value);
        [DllImport("user32", SetLastError=true)] static extern IntPtr SetWindowLongPtrW(IntPtr hwnd, int index, IntPtr value);
        [DllImport("kernel32")] static extern void SetLastError(int error);
        [DllImport("kernel32")] internal static extern SafeProcessHandle OpenProcess(uint access, bool inherit, int pid);
        [DllImport("kernel32")] internal static extern bool GetProcessTimes(SafeProcessHandle handle, out long created,
            out long exited, out long kernel, out long user);
        [DllImport("user32")] internal static extern IntPtr SetActiveWindow(IntPtr hwnd);
        [DllImport("user32")] internal static extern IntPtr GetActiveWindow();
        [DllImport("user32")] internal static extern IntPtr GetFocus();
        [DllImport("user32")] internal static extern bool IsChild(IntPtr parent, IntPtr child);
        [DllImport("shell32", CharSet=CharSet.Unicode)] static extern IntPtr CommandLineToArgvW(string command, out int count);
        [DllImport("kernel32")] static extern IntPtr LocalFree(IntPtr mem);

        internal static void SetOwner(IntPtr hwnd, IntPtr owner) {
            // Never make another process's browser a WinForms child. Chromium
            // needs normal top-level activation for the omnibox, pages and IME.
            SetLastError(0);
            IntPtr previous = SetWindowLongPtrW(hwnd, -8, owner); // GWLP_HWNDPARENT
            int error = Marshal.GetLastWin32Error();
            if (previous == IntPtr.Zero && error != 0) throw new Win32Exception(error);
            if (GetWindow(hwnd, 4) != owner) throw new InvalidOperationException("窗口归属设置失败。");
        }

        internal static void Style(IntPtr hwnd, int index, int value) {
            SetLastError(0);
            if (SetWindowLongW(hwnd, index, value) == 0 && Marshal.GetLastWin32Error() != 0)
                throw new Win32Exception();
        }

        internal static string[] Arguments(string command) {
            int count;
            IntPtr argv = CommandLineToArgvW(command, out count);
            if (argv == IntPtr.Zero) return new string[0];
            try {
                return Enumerable.Range(0, count).Select(i =>
                    Marshal.PtrToStringUni(Marshal.ReadIntPtr(argv, i * IntPtr.Size))).ToArray();
            } finally { LocalFree(argv); }
        }
    }

    internal sealed class Browser {
        internal readonly IntPtr Window;
        internal readonly int Pid;
        internal readonly string Id, Label;
        private readonly bool startHidden;
        private Native.Placement before;
        private int style, extended;
        private IntPtr host;
        private Desk desk;
        private System.Drawing.Rectangle pane;
        private IntPtr moveHook, boundsHook, showHook, activeHook;
        private Native.WindowEvent callback;
        private bool positioning;
        private const uint MoveStart = 0x000A, MoveEnd = 0x000B, LocationChanged = 0x800B;
        private const int StyleIndex = -16, ExIndex = -20, Popup = unchecked((int)0x80000000);
        private const uint Foreground = 3, ObjectShow = 0x8002;
        private const int Frame = unchecked((int)0x80CF0000); // popup, caption, resize and system buttons
        internal bool Attached { get; private set; }
        internal bool Alive {
            get {
                int pid;
                return Native.GetWindowThreadProcessId(Window, out pid) != 0 && pid == Pid;
            }
        }
        public override string ToString() { return Label + "   ·   " + Id; }
        internal Browser(IntPtr window, int pid, string id, string label, bool startHidden = false) {
            Window = window; Pid = pid; Id = id; Label = label;
            this.startHidden = startHidden;
        }

        internal sealed class Engine {
            internal int Pid;
            internal string Id, Label;
            internal long Started;
            internal bool StartHidden;
        }

        // Only watch an explicitly requested, verified Chromium process while
        // it is starting. Its native window exists before it has a title.
        internal sealed class StartupGuard : IDisposable {
            private readonly Engine engine;
            private readonly Native.WindowEvent created;
            private readonly IntPtr hook;
            private readonly Dictionary<IntPtr, int> saved = new Dictionary<IntPtr, int>();
            private const int TaskBits = Native.AppWindow | Native.ToolWindow;
            private bool disposed;

            internal StartupGuard(Engine engine) {
                this.engine = engine;
                created = OnCreate;
                hook = Native.SetWinEventHook(0x8000, ObjectShow, IntPtr.Zero, created, (uint)engine.Pid, 0, 0);
                // The initial scan can finish after the first creation event.
                Native.EnumWindows(delegate(IntPtr h, IntPtr unused) { Guard(h); return true; }, IntPtr.Zero);
            }

            private void OnCreate(IntPtr handle, uint kind, IntPtr h, int obj, int child, uint thread, uint time) {
                if (disposed || obj != 0 || child != 0) return;
                if (kind == 0x8001) saved.Remove(h);
                else Guard(h);
            }

            private bool Matches(IntPtr h) {
                int pid;
                if (Native.GetWindowThreadProcessId(h, out pid) == 0 || pid != engine.Pid ||
                    Native.GetParent(h) != IntPtr.Zero || Native.GetWindow(h, 4) != IntPtr.Zero) return false;
                var name = new StringBuilder(80);
                Native.GetClassName(h, name, name.Capacity);
                return name.ToString() == "Chrome_WidgetWin_1" && Started(pid) == engine.Started;
            }

            private void Guard(IntPtr h) {
                if (!Matches(h)) return;
                if (Native.IsWindowVisible(h) && !saved.ContainsKey(h) && Native.GetWindowTextLengthW(h) == 0) return;
                int previous = Native.GetWindowLongW(h, ExIndex);
                try {
                    Native.Style(h, ExIndex, (previous & ~TaskBits) | Native.ToolWindow);
                    if (!saved.ContainsKey(h)) saved[h] = previous & TaskBits;
                    Native.RemoveTaskButton(h);
                } catch (Win32Exception) { /* A transient window can disappear during creation. */ }
            }

            internal bool Current(Engine e) {
                return engine.Pid == e.Pid && engine.Started == e.Started && engine.Id == e.Id;
            }

            internal void Transfer(Browser b) {
                int bits;
                if (b.Pid == engine.Pid && saved.TryGetValue(b.Window, out bits)) {
                    b.initialTaskBits = bits;
                    saved.Remove(b.Window);
                }
            }

            public void Dispose() {
                disposed = true;
                if (hook != IntPtr.Zero) Native.UnhookWinEvent(hook);
                foreach (var pair in saved) {
                    if (!Matches(pair.Key)) continue;
                    try {
                        Native.Style(pair.Key, ExIndex, (Native.GetWindowLongW(pair.Key, ExIndex) & ~TaskBits) | pair.Value);
                    } catch (Win32Exception) { /* Window already closing. */ }
                }
                saved.Clear();
            }
        }

        private int? initialTaskBits;
        private int startupShellChecks;
        private bool restoreTransitions;
        private const int TransitionsForcedDisabled = 3;

        // Avoid animating an owned pane from Chromium's saved desktop bounds.
        // Limit the override to this window and restore its original behaviour on detach.
        private void SetPaneTransitions(bool disable) {
            int value;
            if (disable) {
                if (!startHidden || Native.DwmGetWindowAttribute(Window, TransitionsForcedDisabled, out value, 4) != 0 ||
                    value != 0) return;
                value = 1;
                restoreTransitions = Native.DwmSetWindowAttribute(Window, TransitionsForcedDisabled, ref value, 4) == 0;
            } else if (restoreTransitions) {
                value = 0;
                Native.DwmSetWindowAttribute(Window, TransitionsForcedDisabled, ref value, 4);
                restoreTransitions = false;
            }
        }

        private static long Started(int pid) {
            // Check for PID reuse without enumerating the process list on the
            // UI thread. Query-only access, restricted to a discovered engine.
            using (var handle = Native.OpenProcess(0x1000, false, pid)) {
                long created, exited, kernel, user;
                if (handle.IsInvalid || !Native.GetProcessTimes(handle, out created, out exited, out kernel, out user))
                    return 0;
                return created;
            }
        }

        // Identify the process while Chromium is still starting. Never open
        // profile databases or CDP. Window detection need not wait on WMI.
        internal static List<Engine> Discover(string runtime, string profiles) {
            var found = new List<Engine>();
            // A still-running .81 sidecar can launch the previous pin until the next tray restart.
            // Keep both exact paths scoped to this installation, never every chrome.exe.
            var allowed = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { runtime };
            if (String.Equals(runtime, Program.Runtime, StringComparison.OrdinalIgnoreCase))
                allowed.Add(Path.Combine(Program.Root, "runtimes", "chromium-159.0.8154.34-aliasmode.1", "chrome.exe"));
            var paths = allowed.Select(path => "ExecutablePath='" + path.Replace("\\", "\\\\").Replace("'", "\\'") + "'");
            using (var query = new ManagementObjectSearcher(
                "SELECT ProcessId, ExecutablePath, CommandLine FROM Win32_Process WHERE Name='chrome.exe' AND ("
                + String.Join(" OR ", paths) + ")"))
            using (var results = query.Get()) {
                foreach (ManagementObject item in results) using (item) {
                    if (!allowed.Contains(item["ExecutablePath"] as string)) continue;
                    string command = item["CommandLine"] as string;
                    if (String.IsNullOrEmpty(command)) continue;
                    string[] args = Native.Arguments(command);
                    if (args.Any(a => a.StartsWith("--type=", StringComparison.Ordinal))) continue;
                    const string data = "--user-data-dir=", label = "--aliasmode-window-label=";
                    string dir = args.FirstOrDefault(a => a.StartsWith(data, StringComparison.Ordinal));
                    if (dir == null) continue;
                    dir = Path.GetFullPath(dir.Substring(data.Length));
                    if (!String.Equals(Path.GetDirectoryName(dir), profiles, StringComparison.OrdinalIgnoreCase)) continue;
                    string id = Path.GetFileName(dir);
                    string name = args.FirstOrDefault(a => a.StartsWith(label, StringComparison.Ordinal));
                    name = name == null ? id : name.Substring(label.Length).TrimEnd(' ', '—');
                    int pid = Convert.ToInt32(item["ProcessId"]);
                    long started = Started(pid);
                    if (started != 0) found.Add(new Engine {
                        Pid = pid, Id = id, Label = name, Started = started,
                        StartHidden = args.Length > 1 && args[1] == "--aliasmode-workbench-start-hidden"
                    });
                }
            }
            return found;
        }

        internal static List<Browser> Find(string runtime, string profiles) {
            return WindowsFor(Discover(runtime, profiles)).GroupBy(w => w.Id)
                .Where(group => group.Count() == 1).Select(group => group.Single()).ToList();
        }

        internal static List<Browser> WindowsFor(IEnumerable<Engine> engines) {
            var found = new List<Browser>();
            var byPid = engines.ToDictionary(e => e.Pid);
            if (byPid.Count == 0) return found;
            var windows = new List<KeyValuePair<int, IntPtr>>();
            Native.EnumWindows(delegate(IntPtr h, IntPtr unused) {
                int pid;
                Native.GetWindowThreadProcessId(h, out pid);
                Engine engine;
                if (byPid.TryGetValue(pid, out engine) && Native.GetWindow(h, 4) == IntPtr.Zero) {
                    var type = new StringBuilder(128);
                    Native.GetClassName(h, type, type.Capacity);
                    // A second unowned window makes this profile ambiguous.
                    if (type.ToString() == "Chrome_WidgetWin_1" &&
                        (Native.IsWindowVisible(h) || (engine.StartHidden && Native.GetWindowTextLengthW(h) > 0)))
                        windows.Add(new KeyValuePair<int, IntPtr>(pid, h));
                }
                return true;
            }, IntPtr.Zero);
            foreach (var pair in windows) {
                var engine = byPid[pair.Key];
                if (pair.Value != IntPtr.Zero && Started(engine.Pid) == engine.Started)
                    found.Add(new Browser(pair.Value, engine.Pid, engine.Id, engine.Label, engine.StartHidden));
            }
            return found.OrderBy(b => b.Label).ToList();
        }

        internal void RevealIfUndocked() {
            if (!startHidden || !Alive || Attached || Native.GetParent(Window) != IntPtr.Zero) return;
            if (initialTaskBits.HasValue) {
                Native.Style(Window, ExIndex, RestoreTaskBits(Native.GetWindowLongW(Window, ExIndex)));
                initialTaskBits = null;
            }
            if (!Native.IsWindowVisible(Window)) Native.ShowWindow(Window, 4);
        }

        private int RestoreTaskBits(int value) {
            return initialTaskBits.HasValue ? (value & ~(Native.AppWindow | Native.ToolWindow)) | initialTaskBits.Value : value;
        }

        internal void Prepare() {
            before.Size = Marshal.SizeOf(typeof(Native.Placement));
            bool visible = Native.IsWindowVisible(Window);
            if (Attached || !Alive || (!visible && !startHidden) || Native.IsHungAppWindow(Window)
                || Native.GetParent(Window) != IntPtr.Zero || !Native.GetWindowPlacement(Window, ref before))
                throw new InvalidOperationException("窗口已变化或未响应，请刷新后重试。");
            style = Native.GetWindowLongW(Window, StyleIndex) & ~0x31000000; // placement restores visible/min/max
            extended = RestoreTaskBits(Native.GetWindowLongW(Window, ExIndex));
            initialTaskBits = null;
            Attached = true;
            SetPaneTransitions(true);
            if (!visible) before.Show = 1;
            else Native.ShowWindow(Window, 0);
            // Exclude this HWND from the shell before creating the host or
            // changing its parent. Clearing APPWINDOW alone still lets Windows
            // create a taskbar button for an unowned top-level window.
            try {
                Native.Style(Window, ExIndex, (extended & ~Native.AppWindow) | Native.ToolWindow);
                Native.RemoveTaskButton(Window);
            } catch {
                Restore();
                throw;
            }
        }

        internal bool Owned {
            get { return Attached && Alive && host != IntPtr.Zero && Native.GetWindow(Window, 4) == host; }
        }

        private bool ShouldShow {
            get { return desk != null && !desk.Staging && !pane.IsEmpty && desk.Visible && desk.WindowState != FormWindowState.Minimized; }
        }

        internal bool CanReceiveInput {
            get { return Owned && ShouldShow && Native.IsWindowVisible(Window); }
        }

        internal bool HasInputFocus {
            get {
                IntPtr focused = Native.GetFocus();
                return Native.GetActiveWindow() == Window &&
                    (focused == Window || Native.IsChild(Window, focused));
            }
        }

        internal void Attach(Desk parent) {
            if (!Attached) Prepare();
            if (desk != null || !Alive || Native.GetWindow(Window, 4) != IntPtr.Zero)
                throw new InvalidOperationException("窗口归属已变化。");
            desk = parent;
            host = parent.Handle;
            Native.Style(Window, StyleIndex, (style & ~Frame) | Popup);
            Native.SetOwner(Window, host);
            EnforceTaskbarStyle();
            // Chromium can independently publish a button after being attached.
            // Check unconditionally for a short time, even if styles did not change.
            if (startHidden) startupShellChecks = 4;
            int pid;
            uint thread = Native.GetWindowThreadProcessId(Window, out pid);
            if (thread == 0 || pid != Pid) throw new InvalidOperationException("浏览器已退出。");
            // Out-of-context events are delivered on the workbench UI thread.
            // Only observe this browser window thread.
            callback = OnWindowEvent;
            moveHook = Native.SetWinEventHook(MoveStart, MoveEnd, IntPtr.Zero, callback, (uint)Pid, thread, 0);
            boundsHook = Native.SetWinEventHook(LocationChanged, LocationChanged, IntPtr.Zero, callback, (uint)Pid, thread, 0);
            showHook = Native.SetWinEventHook(ObjectShow, ObjectShow, IntPtr.Zero, callback, (uint)Pid, thread, 0);
            activeHook = Native.SetWinEventHook(Foreground, Foreground, IntPtr.Zero, callback, (uint)Pid, thread, 0);
            if (moveHook == IntPtr.Zero || boundsHook == IntPtr.Zero || showHook == IntPtr.Zero || activeHook == IntPtr.Zero)
                throw new InvalidOperationException("无法跟踪浏览器窗口。");
        }

        private void OnWindowEvent(IntPtr hook, uint kind, IntPtr hwnd, int obj, int child, uint thread, uint time) {
            if (hwnd != Window || obj != 0 || child != 0 || !Attached || positioning) return;
            if (kind == Foreground && CanReceiveInput) desk.RememberPane(this);
            if (kind == ObjectShow && Owned && startHidden) Native.RemoveTaskButton(Window);
            if (kind == MoveStart && Owned)
                Native.PostMessageW(Window, 0x001F, IntPtr.Zero, IntPtr.Zero); // WM_CANCELMODE
            Pin();
        }

        private void EnforceTaskbarStyle() {
            int current = Native.GetWindowLongW(Window, ExIndex);
            int target = (current & ~Native.AppWindow) | Native.ToolWindow;
            if (current == target) return;
            Native.Style(Window, ExIndex, target);
            Native.RemoveTaskButton(Window);
        }

        internal void CheckStartupButton(bool staging = false) {
            if (startupShellChecks == 0 || !Owned) return;
            if (!staging) --startupShellChecks;
            Native.RemoveTaskButton(Window);
        }

        internal void Pin() {
            if (positioning || !Owned || Native.IsHungAppWindow(Window)) return;
            try { EnforceTaskbarStyle(); }
            catch (Win32Exception) { return; }
            if (!ShouldShow) {
                if (Native.IsWindowVisible(Window)) Native.ShowWindow(Window, 0);
                return;
            }
            var screen = desk.RectangleToScreen(pane);
            Native.Rect inner;
            if (!Native.GetWindowRect(Window, out inner) || screen.Width <= 0 || screen.Height <= 0) return;
            int current = Native.GetWindowLongW(Window, StyleIndex);
            if ((current & 0x31000000) == 0x10000000 && inner.Left == screen.Left &&
                inner.Top == screen.Top && inner.Right == screen.Right && inner.Bottom == screen.Bottom) return;
            positioning = true;
            try {
                // Commit final bounds while still hidden, so neither a saved
                // Chromium placement nor an old pane can paint on first show.
                if ((current & 0x10000000) == 0 &&
                    !Native.SetWindowPos(Window, IntPtr.Zero, screen.Left, screen.Top, screen.Width, screen.Height, 0x214)) return;
                if ((current & 0x21000000) != 0) Native.ShowWindow(Window, 4);
                // Keep all visible panes in the owner's group, never topmost.
                Native.SetWindowPos(Window, IntPtr.Zero, screen.Left, screen.Top, screen.Width, screen.Height, 0x254);
                if (startupShellChecks > 0) Native.RemoveTaskButton(Window);
            } finally { positioning = false; }
        }

        internal void Place(System.Drawing.Rectangle bounds) {
            pane = bounds;
            Pin();
        }

        internal bool RequestClose() {
            return !Alive || (Owned && Native.PostMessageW(Window, 0x0010, IntPtr.Zero, IntPtr.Zero));
        }

        private void Unwatch() {
            if (moveHook != IntPtr.Zero) Native.UnhookWinEvent(moveHook);
            if (boundsHook != IntPtr.Zero) Native.UnhookWinEvent(boundsHook);
            if (showHook != IntPtr.Zero) Native.UnhookWinEvent(showHook);
            if (activeHook != IntPtr.Zero) Native.UnhookWinEvent(activeHook);
            moveHook = boundsHook = showHook = activeHook = IntPtr.Zero;
            callback = null;
        }

        private void DropViewport() {
            desk = null;
            pane = System.Drawing.Rectangle.Empty;
            host = IntPtr.Zero;
            Attached = false;
        }

        internal void Restore() {
            Unwatch();
            if (!Attached || !Alive) { DropViewport(); return; }
            IntPtr parent = Native.GetWindow(Window, 4);
            if (parent != host && parent != IntPtr.Zero && parent != Native.GetDesktopWindow())
                throw new InvalidOperationException("窗口归属已变化。");
            Native.ShowWindow(Window, 0);
            SetPaneTransitions(false);
            try {
                if (host != IntPtr.Zero && parent == host) Native.SetOwner(Window, IntPtr.Zero);
                Native.Style(Window, StyleIndex, style);
                Native.Style(Window, ExIndex, extended);
                if (!Native.SetWindowPos(Window, IntPtr.Zero, 0, 0, 0, 0, 0x37)
                    || !Native.SetWindowPlacement(Window, ref before)) throw new Win32Exception();
                DropViewport();
            } finally {
                // Chromium can process a queued focus change during detachment.
                // Restore a previously minimized browser without activating it.
                if (before.Show == 2) Native.ShowWindow(Window, 7);
                else if (!Native.IsWindowVisible(Window)) Native.ShowWindow(Window, 4);
            }
        }
    }
}
