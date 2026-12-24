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
                if (!first) { MessageBox.Show("工作台已打开。请先还原现有窗口，再重新组合。"); return; }
                try {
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
                var refresh = new Button { Text = "刷新", Bounds = new Rectangle(20,257,95,38) };
                var ok = new Button { Text = "进入工作台", Bounds = new Rectangle(325,257,145,38),
                    BackColor = Color.RoyalBlue, ForeColor = Color.White, FlatStyle = FlatStyle.Flat };
                f.Controls.AddRange(new Control[] { hint, list, refresh, ok });
                Action scan = () => {
                    list.Items.Clear();
                    foreach (var b in Browser.Find(Runtime, Path.Combine(Root, "profiles")))
                        if (ids.Length == 0 || ids.Contains(b.Id)) list.Items.Add(b, ids.Length > 0);
                    if (list.Items.Count == 0)
                        hint.Text = "未找到可组合的窗口。请先在 AliasMode 打开本地 Chromium 环境，关闭多余窗口后点「刷新」。";
                    else hint.Text = "选择 1–4 个已打开的本地 Chromium 环境。\n关闭工作台会还原独立窗口，保留登录状态。";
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
        private readonly Panel bar = new Panel { Dock = DockStyle.Top, Height = 50, BackColor = Color.FromArgb(238,242,249) };
        private readonly System.Windows.Forms.Timer watch = new System.Windows.Forms.Timer { Interval = 600 };
        private int active = 0, mode = 1;
        private bool ready;
        private readonly List<Button> tabs = new List<Button>();
        private readonly List<Button> modes = new List<Button>();
        private Button release;

        internal Desk(List<Browser> windows) {
            items = new List<Browser>(windows);
            Text = "AliasMode · 工作台";
            BackColor = Color.FromArgb(216,224,237);
            Font = new Font("Microsoft YaHei UI", 10);
            MinimumSize = new Size(840,550);
            Size = new Size(1280,820);
            StartPosition = FormStartPosition.CenterScreen;
            Controls.Add(bar);
            MakeTabs();
            watch.Tick += delegate { CheckWindows(); };
            Resize += delegate { if (ready) ArrangeSafely(); };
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
            FormClosed += delegate { watch.Dispose(); };
        }

        protected override void OnShown(EventArgs args) {
            base.OnShown(args);
            try {
                foreach (var b in items) b.Attach(Handle);
                ready = true;
                SelectLayout(0, 1);
                if (!ready) return;
                watch.Start();
            } catch (Exception ex) {
                Close();
                MessageBox.Show("组合失败，已尝试还原窗口。\n" + ex.Message);
            }
        }

        private Button Add(string label, Action action) {
            var button = new Button { Text = label, FlatStyle = FlatStyle.Flat, AutoEllipsis = true,
                UseMnemonic = false, BackColor = Color.White, ForeColor = Color.FromArgb(30,45,67),
                Cursor = Cursors.Hand, TabStop = false };
            button.FlatAppearance.BorderSize = 0;
            button.Click += delegate { action(); };
            bar.Controls.Add(button);
            return button;
        }

        private void MakeTabs() {
            while (bar.Controls.Count > 0) bar.Controls[0].Dispose();
            modes.Clear();
            tabs.Clear();
            for (int i = 0; i < items.Count; i++) {
                int index = i;
                tabs.Add(Add(items[i].Label, () => SelectLayout(index, 1)));
            }
            modes.Add(Add("单窗", () => SelectLayout(active, 1)));
            modes.Add(Add("双栏", () => SelectLayout(active, 2)));
            modes.Add(Add("四格", () => SelectLayout(active, 4)));
            modes[1].Enabled = items.Count > 1;
            modes[2].Enabled = items.Count > 2;
            release = Add("还原窗口", Close);
        }

        internal void SelectLayout(int index, int layout) {
            if (!ready) return;
            active = index;
            mode = layout;
            ArrangeSafely();
            if (ready && items[active].Alive) Native.SetFocus(items[active].Window);
        }

        private void ArrangeSafely() {
            try { Arrange(); }
            catch (Exception ex) {
                Close();
                MessageBox.Show("窗口布局失败，已尝试还原窗口。\n" + ex.Message);
            }
        }

        internal void CheckWindows() {
            var current = items[active];
            if (items.RemoveAll(b => !b.Alive) == 0) return;
            if (items.Count == 0) { Close(); return; }
            active = Math.Max(0, items.IndexOf(current));
            if (items.Count < 3 && mode == 4) mode = 2;
            if (items.Count == 1) mode = 1;
            MakeTabs();
            ArrangeSafely();
        }

        private static void PaintChoice(Button b, bool selected) {
            b.BackColor = selected ? Color.FromArgb(46,94,218) : Color.White;
            b.ForeColor = selected ? Color.White : Color.FromArgb(30,45,67);
        }

        private void Arrange() {
            if (!ready || WindowState == FormWindowState.Minimized) return;
            int width = ClientSize.Width, height = ClientSize.Height - bar.Height;
            int unit = bar.Height, gap = Math.Max(3, unit / 10);
            int slot = (width - 6 * unit - gap * 2) / items.Count;
            for (int i = 0; i < modes.Count; i++) {
                modes[i].SetBounds(width - 6 * unit + i * 13 * unit / 10, gap, 13 * unit / 10 - gap, unit - 2 * gap);
                PaintChoice(modes[i], mode == (1 << i));
            }
            release.SetBounds(width - 2 * unit, gap, 2 * unit - gap, unit - 2 * gap);
            int columns = mode == 1 ? 1 : 2;
            int rows = mode == 4 ? 2 : 1;
            int start = mode == 4 ? 0 : active;
            for (int i = 0; i < items.Count; i++) {
                tabs[i].SetBounds(gap + slot * i, gap, slot - gap, unit - 2 * gap);
                int pos = (items.Count + i - start) % items.Count;
                PaintChoice(tabs[i], pos < mode);
                int x = pos % columns, y = pos / columns;
                var area = pos < mode ? Rectangle.FromLTRB(x * width / columns, bar.Height + y * height / rows,
                    (x + 1) * width / columns - (x + 1 < columns ? 2 : 0),
                    bar.Height + (y + 1) * height / rows - (y + 1 < rows ? 2 : 0)) : Rectangle.Empty;
                items[i].Place(area);
            }
        }
    }
}
