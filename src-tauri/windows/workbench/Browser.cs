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
        [DllImport("user32", SetLastError=true)] static extern IntPtr SetParent(IntPtr hwnd, IntPtr parent);
        [DllImport("kernel32")] static extern void SetLastError(int error);
        [DllImport("kernel32")] internal static extern SafeProcessHandle OpenProcess(uint access, bool inherit, int pid);
        [DllImport("kernel32")] internal static extern bool GetProcessTimes(SafeProcessHandle handle, out long created,
            out long exited, out long kernel, out long user);
        [DllImport("user32")] internal static extern IntPtr SetFocus(IntPtr hwnd);
        [DllImport("user32")] internal static extern IntPtr GetActiveWindow();
        [DllImport("user32")] internal static extern IntPtr GetFocus();
        [DllImport("user32")] internal static extern bool IsChild(IntPtr parent, IntPtr child);
        [DllImport("shell32", CharSet=CharSet.Unicode)] static extern IntPtr CommandLineToArgvW(string command, out int count);
        [DllImport("kernel32")] static extern IntPtr LocalFree(IntPtr mem);

        internal static void Reparent(IntPtr hwnd, IntPtr parent) {
            SetLastError(0);
            IntPtr previous = SetParent(hwnd, parent);
            int error = Marshal.GetLastWin32Error();
            if (previous == IntPtr.Zero && error != 0) throw new Win32Exception(error);
            // Until WS_CHILD is cleared the desktop itself may be returned as parent.
            IntPtr actual = GetParent(hwnd);
            if (actual != parent && !(parent == IntPtr.Zero && actual == GetDesktopWindow()))
                throw new InvalidOperationException("窗口未能切换到目标容器。");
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
        // Each browser has its own clipping parent. Chromium can show its own
        // HWND again, but can never make an inactive parent visible.
        private Panel viewport;
        private IntPtr moveHook, boundsHook;
        private Native.WindowEvent callback;
        private bool positioning;
        private const uint MoveStart = 0x000A, MoveEnd = 0x000B, LocationChanged = 0x800B;
        private const int StyleIndex = -16, ExIndex = -20, Child = 0x40000000;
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
                hook = Native.SetWinEventHook(0x8000, 0x8000, IntPtr.Zero, created, (uint)engine.Pid, 0, 0);
                // The initial scan can finish after the first creation event.
                Native.EnumWindows(delegate(IntPtr h, IntPtr unused) { Guard(h); return true; }, IntPtr.Zero);
            }

            private void OnCreate(IntPtr handle, uint kind, IntPtr h, int obj, int child, uint thread, uint time) {
                if (!disposed && obj == 0 && child == 0) Guard(h);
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
                if (saved.ContainsKey(h) || !Matches(h) || Native.IsWindowVisible(h)) return;
                int previous = Native.GetWindowLongW(h, ExIndex);
                try {
                    Native.Style(h, ExIndex, (previous & ~TaskBits) | Native.ToolWindow);
                    saved[h] = previous & TaskBits;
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
            string exactPath = runtime.Replace("\\", "\\\\").Replace("'", "\\'");
            using (var query = new ManagementObjectSearcher(
                "SELECT ProcessId, ExecutablePath, CommandLine FROM Win32_Process WHERE Name='chrome.exe' AND ExecutablePath='"
                + exactPath + "'"))
            using (var results = query.Get()) {
                foreach (ManagementObject item in results) using (item) {
                    if (!String.Equals(item["ExecutablePath"] as string, runtime, StringComparison.OrdinalIgnoreCase)) continue;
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

        // Chromium is a native child of another process. WinForms does not
        // track it as ActiveControl. A click can reach the page while the
        // keyboard still belongs to a strip button or another pane.
        private sealed class Viewport : Panel {
            internal Action Pressed;
            protected override void WndProc(ref Message m) {
                base.WndProc(ref m);
                if (m.Msg != 0x0210 || Pressed == null) return; // WM_PARENTNOTIFY
                int kind = (int)(m.WParam.ToInt64() & 0xffff);
                if (kind == 0x201 || kind == 0x204 || kind == 0x207 || kind == 0x246)
                    Pressed();
            }
        }

        internal bool CanReceiveInput {
            get { return Attached && Alive && viewport != null && viewport.Visible &&
                Native.GetParent(Window) == host && Native.IsWindowVisible(Window); }
        }

        internal bool HasInputFocus {
            get {
                IntPtr focused = Native.GetFocus();
                return focused == Window || Native.IsChild(Window, focused);
            }
        }

        internal void Attach(Desk parent) {
            if (!Attached) Prepare();
            if (viewport != null || !Alive || Native.GetParent(Window) != IntPtr.Zero)
                throw new InvalidOperationException("窗口归属已变化。");
            viewport = new Viewport { Visible = false, TabStop = false, BackColor = parent.BackColor,
                Pressed = () => parent.FocusPane(this) };
            parent.Controls.Add(viewport);
            host = viewport.Handle;
            Native.Style(Window, StyleIndex, (style & ~Frame) | Child);
            Native.Reparent(Window, host);
            EnforceTaskbarStyle();
            int pid;
            uint thread = Native.GetWindowThreadProcessId(Window, out pid);
            if (thread == 0 || pid != Pid) throw new InvalidOperationException("浏览器已退出。");
            // Out-of-context events are delivered on the workbench UI thread.
            // Restrict both subscriptions to this browser's own window thread.
            callback = OnWindowEvent;
            moveHook = Native.SetWinEventHook(MoveStart, MoveEnd, IntPtr.Zero, callback, (uint)Pid, thread, 0);
            boundsHook = Native.SetWinEventHook(LocationChanged, LocationChanged, IntPtr.Zero, callback, (uint)Pid, thread, 0);
        }

        private void OnWindowEvent(IntPtr hook, uint kind, IntPtr hwnd, int obj, int child, uint thread, uint time) {
            if (hwnd != Window || obj != 0 || child != 0 || !Attached || positioning) return;
            if (kind == MoveStart && Alive && Native.GetParent(Window) == host)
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

        internal void Pin() {
            if (positioning || !Attached || viewport == null || !Alive ||
                Native.GetParent(Window) != host || Native.IsHungAppWindow(Window)) return;
            // Chromium may rewrite its extended styles after initializing its
            // native frame. Check inactive panes too, without showing them.
            try { EnforceTaskbarStyle(); }
            catch (Win32Exception) { return; }
            if (!viewport.Visible) return;
            Native.Rect outer, inner;
            if (!Native.GetWindowRect(host, out outer) || !Native.GetWindowRect(Window, out inner)) return;
            int width = outer.Right - outer.Left, height = outer.Bottom - outer.Top;
            if (width <= 0 || height <= 0) return;
            int current = Native.GetWindowLongW(Window, StyleIndex);
            if ((current & 0x31000000) == 0x10000000 && inner.Left == outer.Left &&
                inner.Top == outer.Top && inner.Right == outer.Right && inner.Bottom == outer.Bottom) return;
            positioning = true;
            try {
                if ((current & 0x21000000) != 0) Native.ShowWindow(Window, 4);
                // NOZORDER | NOACTIVATE | SHOWWINDOW. Never raise the child
                // above sibling viewports or move focus during a correction.
                Native.SetWindowPos(Window, IntPtr.Zero, 0, 0, width, height, 0x54);
            } finally { positioning = false; }
        }

        internal void Place(System.Drawing.Rectangle bounds) {
            if (!Alive || !Attached || Native.GetParent(Window) != host) return;
            if (bounds.IsEmpty) { viewport.Hide(); return; }
            viewport.Bounds = bounds;
            viewport.Show();
            Pin();
        }

        internal bool RequestClose() {
            // Let Chromium handle beforeunload, downloads and session persistence.
            // Never close a detached window, retry automatically or kill the process.
            return !Alive || (Attached && Native.GetParent(Window) == host &&
                Native.PostMessageW(Window, 0x0010, IntPtr.Zero, IntPtr.Zero)); // WM_CLOSE
        }

        private void Unwatch() {
            if (moveHook != IntPtr.Zero) Native.UnhookWinEvent(moveHook);
            if (boundsHook != IntPtr.Zero) Native.UnhookWinEvent(boundsHook);
            moveHook = boundsHook = IntPtr.Zero;
            callback = null;
        }

        private void DropViewport() {
            if (viewport != null) {
                viewport.Dispose();
                viewport = null;
            }
            host = IntPtr.Zero;
            Attached = false;
        }

        internal void Restore() {
            Unwatch();
            if (!Attached || !Alive) { DropViewport(); return; }
            IntPtr parent = Native.GetParent(Window);
            if (parent != host && parent != IntPtr.Zero && parent != Native.GetDesktopWindow())
                throw new InvalidOperationException("窗口归属已变化。");
            Native.ShowWindow(Window, 0);
            try {
                if (host != IntPtr.Zero && parent == host) Native.Reparent(Window, IntPtr.Zero);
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
