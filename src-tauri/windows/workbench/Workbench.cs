// Windows workbench addition to the AliasMode fork. Apache-2.0.
using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Threading;
using System.Windows.Forms;

namespace AliasMode.Workbench {
    internal static class Program {
        internal static readonly string Root = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "com.aliasmode.desktop");
        internal static readonly string Runtime = Path.Combine(Root, "runtimes", RuntimePin.Directory, "chrome.exe");

        [STAThread]
        static void Main(string[] ids) {
            bool first;
            using (var guard = new Mutex(true, @"Local\AliasMode.Workbench.Windows", out first)) {
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                if (!first) { MessageBox.Show("工作台已启动。请从单窗口版的环境列表点「打开」或「合并到工作台」。"); return; }
                try {
                    if (ids.Length == 1 && ids[0] == "--managed") {
                        using (var context = new Managed(Path.Combine(Root, "profiles"), Console.In))
                            Application.Run(context);
                        return;
                    }
                    var picked = Choose(ids);
                    if (picked != null) using (var form = new Desk(picked)) Application.Run(form);
                } catch (Exception ex) { MessageBox.Show(ex.Message, "AliasMode · 工作台"); }
            }
        }

        private static List<Browser> Choose(string[] ids) {
            using (var f = new Form { Text = "AliasMode · 组合窗口", ClientSize = new Size(490,315),
                StartPosition = FormStartPosition.CenterScreen, FormBorderStyle = FormBorderStyle.FixedDialog,
                MaximizeBox = false, Font = new Font("Microsoft YaHei UI", 10), BackColor = Color.White }) {
                var list = new CheckedListBox { Bounds = new Rectangle(20,72,450,170), CheckOnClick = true,
                    IntegralHeight = false, BorderStyle = BorderStyle.FixedSingle, HorizontalScrollbar = true };
                var hint = new Label { Bounds = new Rectangle(20,15,452,52),
                    Text = "选择 1–4 个已打开的本地 Chromium 环境。\n每个环境请只保留一个窗口，可在窗口内打开多个网页。" };
                var refresh = new StripButton(Tool.Secondary, "刷新", 0) { Bounds = new Rectangle(20,257,95,38) };
                var ok = new StripButton(Tool.Primary, "组合所选环境", 0) { Bounds = new Rectangle(325,257,145,38) };
                f.Controls.AddRange(new Control[] { hint, list, refresh, ok });
                Action scan = () => {
                    list.Items.Clear();
                    foreach (var b in Browser.Find(Runtime, Path.Combine(Root, "profiles")))
                        if (ids.Length == 0 || ids.Contains(b.Id)) list.Items.Add(b, ids.Length > 0);
                    if (list.Items.Count == 0)
                        hint.Text = "未找到可组合的窗口。请先在 AliasMode 打开本地 Chromium 环境，关闭多余窗口后点「刷新」。";
                    else hint.Text = "选择 1–4 个已打开的本地 Chromium 环境。\n点 × 关闭组内浏览器，点「全部拆分」保留独立窗口。";
                };
                refresh.Click += delegate { scan(); };
                ok.Click += delegate {
                    if (list.CheckedItems.Count < 1 || list.CheckedItems.Count > 4) {
                        MessageBox.Show(f, "请选择 1–4 个环境。"); return;
                    }
                    f.DialogResult = DialogResult.OK;
                };
                scan();
                if (ids.Length > 0 && ids.Length <= 4 && list.Items.Count == ids.Length &&
                    list.Items.Cast<Browser>().Select(b => b.Id).Distinct().Count() == ids.Length)
                    return ids.Select(id => list.Items.Cast<Browser>().Single(b => b.Id == id)).ToList();
                return f.ShowDialog() == DialogResult.OK ? list.CheckedItems.Cast<Browser>().ToList() : null;
            }
        }
    }

    internal sealed class Desk : Form {
        private readonly List<Browser> items;
        internal readonly Panel bar = new Panel { Dock = DockStyle.Top, Height = 52, BackColor = StripButton.Surface };
        private readonly ToolTip tips = new ToolTip { InitialDelay = 380, ReshowDelay = 100 };
        private readonly System.Windows.Forms.Timer watch = new System.Windows.Forms.Timer { Interval = 600 };
        private int active = 0, mode = 1;
        private Browser inputPane;
        private int focusRevision;
        private bool ready, releasing, closeWhenReady;
        private readonly int batchSize;
        private int completed = -1;
        private int stagingTicks;
        internal bool Staging { get; private set; }
        internal int PaneCount { get { return items.Count; } }
        internal event Action CloseRequested;
        private readonly List<StripButton> tabs = new List<StripButton>();
        private readonly List<StripButton> modes = new List<StripButton>();
        private StripButton detach, release;

        internal Desk(List<Browser> windows, int pendingCount = 0) {
            items = new List<Browser>(windows);
            batchSize = pendingCount;
            Staging = pendingCount > 0;
            Text = "AliasMode · 工作台";
            Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            BackColor = Color.FromArgb(216,224,237);
            Font = new Font("Microsoft YaHei UI", 10);
            Rectangle screen = Screen.FromPoint(Cursor.Position).WorkingArea;
            float scale;
            using (var graphics = Graphics.FromHwnd(IntPtr.Zero)) scale = graphics.DpiX / 96f;
            MinimumSize = new Size(Math.Min(840, screen.Width), Math.Min(550, screen.Height));
            Size = new Size(Math.Min((int)(1280*scale), (int)(screen.Width*0.94)),
                            Math.Min((int)(820*scale), (int)(screen.Height*0.92)));
            StartPosition = FormStartPosition.CenterScreen;
            Controls.Add(bar);
            if (Staging) {
                bar.Visible = false;
                BackColor = StripButton.Surface;
                DoubleBuffered = true;
                ResizeRedraw = true;
                ShowProgress(0);
            } else MakeTabs();
            watch.Tick += delegate {
                if (!Staging) { CheckWindows(); return; }
                Invalidate(new Rectangle(0, ClientSize.Height / 2 - 110, ClientSize.Width, 220));
                // Chromium can republish its shell button after attachment.
                // Keep the post-reveal checks available even on a slow start.
                if (++stagingTicks % 8 == 0) {
                    foreach (var b in items) { b.Pin(); b.CheckStartupButton(true); }
                }
            };
            Resize += delegate { if (ready) ArrangeSafely(); };
            LocationChanged += delegate { if (ready) SyncPanes(); };
            VisibleChanged += delegate { if (ready) SyncPanes(); };
            FormClosing += delegate(object sender, FormClosingEventArgs e) {
                ready = false;
                watch.Stop();
                var errors = new List<string>();
                foreach (var w in items) {
                    try { w.Restore(); } catch (Exception ex) { errors.Add(w.Label + "  " + ex.Message); }
                }
                if (errors.Count > 0) {
                    e.Cancel = true;
                    MessageBox.Show(this, "部分窗口未还原，请再次点击还原。\n" + String.Join("\n", errors));
                }
            };
            FormClosed += delegate { watch.Dispose(); tips.Dispose(); };
        }

        internal void ShowProgress(int done) {
            if (!Staging || completed == done) return;
            completed = done;
            Text = "AliasMode  ·  " + (closeWhenReady ? "正在关闭 " : "正在启动 ") + completed + "/" + batchSize;
            Invalidate();
        }

        protected override void OnPaint(PaintEventArgs e) {
            base.OnPaint(e);
            if (!Staging) return;
            var g = e.Graphics;
            int cx = ClientSize.Width / 2, cy = ClientSize.Height / 2;
            int d = Math.Min(56, Math.Max(28, Font.Height * 3 / 2));
            g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
            using (var track = new Pen(Color.FromArgb(219,228,249), 4))
            using (var accent = new Pen(Color.FromArgb(49,100,236), 4)) {
                accent.StartCap = accent.EndCap = System.Drawing.Drawing2D.LineCap.Round;
                g.DrawEllipse(track, cx-d/2, cy-d-12, d, d);
                g.DrawArc(accent, cx-d/2, cy-d-12, d, d, (Environment.TickCount & 0x7fffffff) / 3 % 360, 104);
            }
            const TextFormatFlags centered = TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter;
            TextRenderer.DrawText(g, closeWhenReady ? "启动完成后将关闭这组窗口" : "正在启动环境   " + completed + " / " + batchSize,
                Font, new Rectangle(0,cy,ClientSize.Width,Font.Height*2), Color.FromArgb(30,46,78), centered);
        }

        internal void FinishStartup() {
            if (!Staging) return;
            watch.Stop();
            Staging = false;
            if (items.Count == 0) { ReleaseAll(); return; }
            watch.Interval = 600;
            MakeTabs();
            bar.Visible = true;
            CheckWindows();
            if (!ready) return;
            watch.Start();
            if (closeWhenReady) { Close(); return; }
            SelectLayout(0, 1);
        }

        protected override void WndProc(ref Message message) {
            if (message.Msg == 0x0010 && Staging && !releasing) {
                closeWhenReady = true;
                Text = "AliasMode  ·  正在关闭 " + completed + "/" + batchSize;
                Invalidate();
                return;
            }
            // Handle WM_CLOSE itself. Framework CloseReason varies depending
            // on whether Windows first sent a system-menu command.
            if (message.Msg == 0x0010 && ready && !releasing && items.Count > 0) {
                if (CloseRequested != null) CloseRequested();
                var failed = new List<string>();
                foreach (var w in items.ToArray()) {
                    if (!w.RequestClose()) failed.Add(w.Label);
                }
                // Keep the parent alive for Chromium's confirmation dialogs.
                // A cancelled prompt leaves the browser in its own tab.
                watch.Interval = 80;
                if (failed.Count > 0)
                    MessageBox.Show(this, "以下环境未能接收关闭请求，已保留在工作台。\n" + String.Join("\n", failed));
                return;
            }
            base.WndProc(ref message);
        }

        internal void Stage() {
            if (ready) return;
            // Attach existing windows before the first frame. A cold batch
            // starts with no panes and keeps this host for subsequent appends.
            if (!IsHandleCreated) CreateHandle();
            foreach (var b in items) b.Attach(this);
            ready = true;
            Arrange();
        }

        protected override void OnLoad(EventArgs args) {
            base.OnLoad(args);
            try { Stage(); }
            catch (Exception ex) {
                ReleaseAll();
                MessageBox.Show("组合失败，已尝试还原窗口。\n" + ex.Message);
            }
        }

        private void SyncPanes() {
            foreach (var b in items) b.Pin();
        }

        internal void RememberPane(Browser browser) {
            if (ready && items.Contains(browser) && browser.CanReceiveInput) inputPane = browser;
        }

        private void FocusPane(Browser browser) {
            ++focusRevision;
            if (!ready || releasing || WindowState == FormWindowState.Minimized ||
                !items.Contains(browser) || !browser.CanReceiveInput) return;
            inputPane = browser;
            IntPtr current = Native.GetActiveWindow();
            if (current != browser.Window && (current == Handle || items.Any(b => b.Window == current)) &&
                !Native.IsHungAppWindow(browser.Window)) Native.SetActiveWindow(browser.Window);
        }

        protected override void OnActivated(EventArgs args) {
            base.OnActivated(args);
            if (!ready || releasing || Staging) return;
            int revision = ++focusRevision;
            // Wait for WinForms to finish restoring its managed toolbar.
            // Never steal a pending toolbar click or undo a newer selection.
            BeginInvoke((Action)delegate {
                if (IsDisposed || !ready || releasing || items.Count == 0 || revision != focusRevision ||
                    Native.GetActiveWindow() != Handle || (Control.MouseButtons & MouseButtons.Left) != 0 ||
                    bar.Controls.Cast<Control>().Any(c => c.Capture)) return;
                var target = inputPane != null && inputPane.CanReceiveInput ? inputPane : items[active];
                FocusPane(target);
            });
        }

        protected override void OnShown(EventArgs args) {
            base.OnShown(args);
            if (!ready) return;
            if (Staging) { watch.Interval = 45; watch.Start(); return; }
            SelectLayout(active, mode);
            if (ready) watch.Start();
        }

        internal void ReleaseAll() {
            releasing = true;
            try { Close(); }
            finally { releasing = false; }
        }

        private StripButton Add(Tool tool, string label, Action action) {
            var button = new StripButton(tool, label, tabs.Count + 1);
            tips.SetToolTip(button, label);
            button.Click += delegate { action(); };
            bar.Controls.Add(button);
            return button;
        }

        private void MakeTabs() {
            tips.RemoveAll();
            while (bar.Controls.Count > 0) bar.Controls[0].Dispose();
            modes.Clear();
            tabs.Clear();
            for (int i = 0; i < items.Count; i++) {
                int index = i;
                tabs.Add(Add(Tool.Profile, items[i].Label, () => SelectLayout(index, 1)));
            }
            modes.Add(Add(Tool.One, "单窗", () => SelectLayout(active, 1)));
            modes.Add(Add(Tool.Two, "双栏", () => SelectLayout(active, 2)));
            modes.Add(Add(Tool.Four, "四格", () => SelectLayout(active, 4)));
            modes[1].Enabled = items.Count > 1;
            modes[2].Enabled = items.Count > 2;
            detach = Add(Tool.Detach, "拆出当前", DetachActive);
            release = Add(Tool.Release, "全部拆分", ReleaseAll);
        }

        internal void DetachActive() {
            if (!ready) return;
            if (items.Count == 1) { ReleaseAll(); return; }
            try { items[active].Restore(); }
            catch (Exception ex) { MessageBox.Show(this, ex.Message); return; }
            items.RemoveAt(active);
            active = Math.Min(active, items.Count - 1);
            mode = 1;
            MakeTabs();
            ArrangeSafely();
            if (ready) FocusPane(items[active]);
        }

        internal bool ActivateProfile(string id) {
            int index = items.FindIndex(w => w.Id == id && w.Alive);
            if (index < 0 || !ready) return false;
            if (Staging || !Visible) return true;
            if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
            Activate();
            SelectLayout(index, 1);
            return true;
        }

        internal void Append(Browser b, bool activate = true) {
            if (items.Any(w => w.Id == b.Id && w.Alive)) { ActivateProfile(b.Id); return; }
            if (items.Count >= 4) {
                b.RevealIfUndocked();
                MessageBox.Show(this, "工作台最多容纳四个环境。新增环境已保留在独立窗口。");
                return;
            }
            if (!ready) { items.Add(b); MakeTabs(); return; }
            try { b.Attach(this); }
            catch {
                b.Restore();
                throw;
            }
            items.Add(b);
            if (Staging) { b.Pin(); return; }
            MakeTabs();
            if (activate) ActivateProfile(b.Id);
            else ArrangeSafely();
        }

        internal void SelectLayout(int index, int layout) {
            if (!ready) return;
            active = index;
            mode = layout;
            ArrangeSafely();
            if (ready) FocusPane(items[active]);
        }

        private void ArrangeSafely() {
            try { Arrange(); }
            catch (Exception ex) {
                ReleaseAll();
                MessageBox.Show("窗口布局失败，已尝试还原窗口。\n" + ex.Message);
            }
        }

        internal void CheckWindows() {
            if (!ready || items.Count == 0) return;
            if (watch.Interval != 600) watch.Interval = 600;
            var current = items[active];
            foreach (var item in items) {
                if (!item.Alive) item.Restore();
                else if (WindowState != FormWindowState.Minimized) {
                    item.Pin();
                    item.CheckStartupButton();
                }
            }
            if (items.RemoveAll(b => !b.Attached) == 0) return;
            if (items.Count == 0) { ReleaseAll(); return; }
            active = Math.Max(0, items.IndexOf(current));
            if (items.Count < 3 && mode == 4) mode = 2;
            if (items.Count == 1) mode = 1;
            MakeTabs();
            if (!current.Alive) SelectLayout(active, mode);
            else ArrangeSafely();
        }

        private void Arrange() {
            if (!ready || Staging || items.Count == 0) return;
            if (WindowState == FormWindowState.Minimized) { SyncPanes(); return; }
            float scale;
            using (var g = CreateGraphics()) scale = g.DpiX / 96f;
            scale = Math.Min(scale, ClientSize.Width / 730f);
            bar.Height = (int)Math.Round(50 * scale);
            int width = ClientSize.Width, height = ClientSize.Height - bar.Height;
            int gap = (int)(8*scale), h = bar.Height - 2*gap;
            int layoutWidth = (int)((width >= 1060*scale ? 76 : 40)*scale);
            int actionWidth = (int)((width >= 880*scale ? 100 : 42)*scale);
            int right = width - gap - 2*actionWidth;
            int tools = right - 3*layoutWidth - gap;
            int slot = Math.Min((int)(218*scale), (tools - gap*2) / items.Count);
            Text = "AliasMode  ·  " + items[active].Label;
            tips.SetToolTip(detach, "拆出当前环境  " + items[active].Label);
            for (int i = 0; i < modes.Count; i++) {
                modes[i].SetBounds(tools + i*layoutWidth, gap, layoutWidth-2, h);
                modes[i].Chosen = mode == (1 << i);
            }
            detach.SetBounds(right, gap, actionWidth, h);
            release.SetBounds(right + actionWidth, gap, actionWidth, h);
            int columns = mode == 1 ? 1 : 2;
            int rows = mode == 4 ? 2 : 1;
            int start = mode == 4 ? 0 : active;
            for (int i = 0; i < items.Count; i++) {
                tabs[i].SetBounds(gap + slot * i, gap, slot - gap/2, h);
                int pos = (items.Count + i - start) % items.Count;
                tabs[i].Chosen = i == active;
                int x = pos % columns, y = pos / columns;
                var area = pos < mode ? Rectangle.FromLTRB(x * width / columns, bar.Height + y * height / rows,
                    (x + 1) * width / columns - (x + 1 < columns ? 2 : 0),
                    bar.Height + (y + 1) * height / rows - (y + 1 < rows ? 2 : 0)) : Rectangle.Empty;
                items[i].Place(area);
            }
        }
    }
}
