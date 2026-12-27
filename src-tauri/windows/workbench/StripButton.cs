// AliasMode Windows fork. The tab strip uses the dashboard's neutral surfaces and blue accent.
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Windows.Forms;

namespace AliasMode.Workbench {
    internal enum Tool { Profile, One, Two, Four, Detach, Release, Primary, Secondary }

    internal sealed class StripButton : Button {
        internal static readonly Color Surface = Color.FromArgb(244,245,248);
        static readonly Color Blue = Color.FromArgb(51,102,230);
        static readonly Color Ink = Color.FromArgb(27,34,50);
        static readonly Color Quiet = Color.FromArgb(79,88,107);
        static readonly Color Line = Color.FromArgb(212,218,229);
        private bool hot, down, chosen;
        private readonly Tool kind;
        private readonly string badge;
        private readonly string caption;
        internal bool Chosen {
            get { return chosen; }
            set { if (value != chosen) { chosen = value; Invalidate(); } }
        }

        internal StripButton(Tool action, string label, int number) {
            kind = action;
            Text = AccessibleName = label;
            UseMnemonic = false;
            int serial = label.LastIndexOf(" · #", StringComparison.Ordinal);
            badge = serial >= 0 ? label.Substring(serial + 4) : number.ToString();
            caption = serial >= 0 ? label.Substring(0, serial) : label;
            if (badge.Length > 3) { badge = number.ToString(); caption = label; }
            SetStyle(ControlStyles.UserPaint | ControlStyles.OptimizedDoubleBuffer |
                ControlStyles.ResizeRedraw | ControlStyles.AllPaintingInWmPaint, true);
            Cursor = Cursors.Hand;
            FlatStyle = FlatStyle.Flat;
            FlatAppearance.BorderSize = 0;
        }

        protected override void OnMouseEnter(EventArgs e) { base.OnMouseEnter(e); hot = true; Invalidate(); }
        protected override void WndProc(ref Message m) {
            // Switching to the owned Chromium window can drop the Button's capture
            // before UP arrives. Commit tab selection on DOWN, like a native tab.
            // Detach and other actions retain release-to-confirm semantics.
            if (kind == Tool.Profile && (m.Msg == 0x0201 || m.Msg == 0x0203)) {
                if (Enabled && ClientRectangle.Contains(new Point(unchecked((int)m.LParam.ToInt64()))))
                    PerformClick();
                return;
            }
            base.WndProc(ref m);
        }
        protected override void OnMouseLeave(EventArgs e) { base.OnMouseLeave(e); hot = down = false; Invalidate(); }
        protected override void OnMouseDown(MouseEventArgs e) { base.OnMouseDown(e); down = true; Invalidate(); }
        protected override void OnMouseUp(MouseEventArgs e) { base.OnMouseUp(e); down = false; Invalidate(); }

        private static void Box(Graphics g, RectangleF rect, float radius, Color fill, Color stroke) {
            float d = radius * 2;
            using (var shape = new GraphicsPath()) {
                shape.AddArc(rect.Left, rect.Top, d, d, 180, 90);
                shape.AddArc(rect.Right-d, rect.Top, d, d, 270, 90);
                shape.AddArc(rect.Right-d, rect.Bottom-d, d, d, 0, 90);
                shape.AddArc(rect.Left, rect.Bottom-d, d, d, 90, 90);
                shape.CloseFigure();
                using (var brush = new SolidBrush(fill)) g.FillPath(brush, shape);
                if (!stroke.IsEmpty) using (var pen = new Pen(stroke)) g.DrawPath(pen, shape);
            }
        }

        private void Symbol(Graphics g, Color color, float left, float top, float scale) {
            var state = g.Save();
            g.TranslateTransform(left, top);
            g.ScaleTransform(scale, scale);
            using (var p = new Pen(color, 1.5f) { LineJoin = LineJoin.Round, StartCap = LineCap.Round, EndCap = LineCap.Round }) {
                if (kind == Tool.Detach) {
                    g.DrawLines(p, new[] { new Point(8,4), new Point(2,4), new Point(2,16), new Point(14,16), new Point(14,10) });
                    g.DrawLines(p, new[] { new Point(11,2), new Point(16,2), new Point(16,7) });
                    g.DrawLine(p, 16,2,8,10);
                } else if (kind == Tool.Release) {
                    g.DrawRectangle(p, 6,2,10,10);
                    g.DrawLines(p, new[] {new Point(2,6), new Point(2,16), new Point(12,16)});
                } else {
                    g.DrawRectangle(p, 1,2,16,14);
                    if (kind != Tool.One) g.DrawLine(p, 9,2,9,16);
                    if (kind == Tool.Four) g.DrawLine(p, 1,9,17,9);
                }
            }
            g.Restore(state);
        }

        protected override void OnPaint(PaintEventArgs e) {
            Graphics g = e.Graphics;
            g.Clear(Parent == null ? Surface : Parent.BackColor);
            g.SmoothingMode = SmoothingMode.AntiAlias;
            float s = Height / 36f;
            bool profile = kind == Tool.Profile, primary = kind == Tool.Primary;
            bool solid = primary || chosen;
            Color fill = primary ? Blue : down ? Color.FromArgb(219,227,244) : chosen ? Color.White :
                hot && Enabled ? Color.FromArgb(231,235,244) : Parent.BackColor;
            Color edge = chosen || kind == Tool.Secondary ? Line : Color.Empty;
            Color ink = !Enabled ? Color.FromArgb(144,151,166) : primary ? Color.White :
                chosen && !profile ? Blue : chosen || hot ? Ink : Quiet;
            if (primary && hot) fill = Color.FromArgb(42,88,207);
            Box(g, new RectangleF(0.5f,0.5f,Width-1,Height-1), 8*s, fill, Focused && ShowFocusCues ? Blue : edge);
            const TextFormatFlags text = TextFormatFlags.SingleLine | TextFormatFlags.VerticalCenter |
                TextFormatFlags.NoPrefix | TextFormatFlags.NoPadding | TextFormatFlags.EndEllipsis;
            using (var font = new Font("Microsoft YaHei UI", 13*s, solid ? FontStyle.Bold : FontStyle.Regular, GraphicsUnit.Pixel)) {
                if (profile) {
                    int size = (int)(22*s), x = (int)(9*s), y = (Height-size)/2;
                    int w = badge.Length == 3 ? (int)(30*s) : size;
                    var chip = new Rectangle(x, y, w, size);
                    Box(g, chip, 6*s, chosen ? Blue : Color.FromArgb(225,230,241), Color.Empty);
                    using (var n = new Font("Segoe UI", 12*s, FontStyle.Bold, GraphicsUnit.Pixel))
                        TextRenderer.DrawText(g, badge, n, chip, chosen ? Color.White : Quiet, text | TextFormatFlags.HorizontalCenter);
                    int start = chip.Right + (int)(9*s);
                    TextRenderer.DrawText(g, caption, font, new Rectangle(start,0,Math.Max(1,Width-start-x),Height), ink, text);
                } else if (kind == Tool.Primary || kind == Tool.Secondary) {
                    TextRenderer.DrawText(g, caption, font, ClientRectangle, ink, text | TextFormatFlags.HorizontalCenter);
                } else {
                    const TextFormatFlags toolText = TextFormatFlags.SingleLine | TextFormatFlags.VerticalCenter |
                        TextFormatFlags.NoPrefix | TextFormatFlags.NoPadding;
                    int width = TextRenderer.MeasureText(g, caption, font, new Size(1200, Height), toolText).Width;
                    bool show = Width >= width + 36*s;
                    float left = (Width - (show ? width+25*s : 18*s))/2;
                    Symbol(g, ink, left, (Height-18*s)/2, s);
                    if (show) {
                        int start = (int)(left+25*s);
                        TextRenderer.DrawText(g, caption, font, new Rectangle(start,0,Width-start,Height), ink, toolText);
                    }
                }
            }
        }
    }
}
