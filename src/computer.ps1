# Persistent unlimited multi-cursor desktop-control helper.
# Reads one JSON command per line from stdin, writes one JSON reply per line to stdout.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -ReferencedAssemblies System.Drawing, System.Windows.Forms -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

public class CursorState {
    public string Id;
    public int X;
    public int Y;
    public Color Color;
}

public sealed class CursorOverlay : Form {
    static readonly object LockObj = new object();
    static CursorOverlay Instance;
    static Thread UiThread;

    protected override CreateParams CreateParams {
        get {
            var cp = base.CreateParams;
            cp.ExStyle |= 0x80000 | 0x20 | 0x8 | 0x80; // LAYERED | TRANSPARENT | TOPMOST | TOOLWINDOW
            return cp;
        }
    }
    protected override bool ShowWithoutActivation { get { return true; } }

    public CursorOverlay() {
        FormBorderStyle = FormBorderStyle.None;
        StartPosition = FormStartPosition.Manual;
        Bounds = Screen.PrimaryScreen.Bounds;
        TopMost = true;
        ShowInTaskbar = false;
        BackColor = Color.FromArgb(255, 0, 255);
        TransparencyKey = Color.FromArgb(255, 0, 255);
        DoubleBuffered = true;
    }

    protected override void OnPaint(PaintEventArgs e) {
        var g = e.Graphics;
        g.SmoothingMode = SmoothingMode.AntiAlias;
        var list = Desk.SnapshotCursors();
        double sc = Desk.Scale;
        using (var font = new Font("Segoe UI", 8.5f, FontStyle.Bold))
        foreach (var c in list) {
            int px = (int)Math.Round(c.X * sc);
            int py = (int)Math.Round(c.Y * sc);
            Desk.DrawCursorArrow(g, px, py, c.Id, c.Color, font, 1.0f);
        }
    }

    public static void EnsureVisible(bool show) {
        lock (LockObj) {
            if (!show) {
                if (Instance != null && !Instance.IsDisposed) {
                    try { Instance.BeginInvoke((Action)(() => Instance.Hide())); } catch { }
                }
                return;
            }
            if (UiThread == null) {
                UiThread = new Thread(() => {
                    try {
                        Instance = new CursorOverlay();
                        Application.Run(Instance);
                    } catch { }
                });
                UiThread.IsBackground = true;
                UiThread.SetApartmentState(ApartmentState.STA);
                UiThread.Start();
                Thread.Sleep(50);
            } else if (Instance != null && !Instance.IsDisposed) {
                try { Instance.BeginInvoke((Action)(() => { if (!Instance.Visible) Instance.Show(); Instance.Invalidate(); })); } catch { }
            }
        }
    }

    public static void RefreshNow() {
        lock (LockObj) {
            if (Instance != null && !Instance.IsDisposed && Instance.Visible) {
                try { Instance.BeginInvoke((Action)(() => Instance.Invalidate())); } catch { }
            }
        }
    }
}

public static class Desk {
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
    [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint n, INPUT[] inputs, int size);
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public InputUnion u; }
    [StructLayout(LayoutKind.Explicit)] struct InputUnion { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
    [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx, dy; public uint mouseData, dwFlags, time; public IntPtr extra; }
    [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort vk, scan; public uint flags, time; public IntPtr extra; }

    static readonly object CurLock = new object();
    static readonly Dictionary<string, CursorState> Cursors = new Dictionary<string, CursorState>(StringComparer.OrdinalIgnoreCase);
    static int ColorSeq = 0;
    public static bool OverlayEnabled = true;
    public static double Scale = 1.0;

    public static void Init() { try { SetProcessDPIAware(); } catch { } }

    // Golden-angle HSV -> RGB: generates an infinite sequence of visually distinct colors.
    static Color NextColor(int index) {
        double h = (index * 137.50776405) % 360.0;
        double s = 0.78, v = 0.96;
        double c = v * s, x = c * (1 - Math.Abs((h / 60.0) % 2 - 1)), m = v - c;
        double r = 0, g = 0, b = 0;
        if (h < 60) { r = c; g = x; }
        else if (h < 120) { r = x; g = c; }
        else if (h < 180) { g = c; b = x; }
        else if (h < 240) { g = x; b = c; }
        else if (h < 300) { r = x; b = c; }
        else { r = c; b = x; }
        return Color.FromArgb((int)((r + m) * 255), (int)((g + m) * 255), (int)((b + m) * 255));
    }

    static void Send(INPUT[] items) { SendInput((uint)items.Length, items, Marshal.SizeOf(typeof(INPUT))); }
    static INPUT Mouse(uint flags, uint data) { var i = new INPUT(); i.type = 0; i.u.mi.dwFlags = flags; i.u.mi.mouseData = data; return i; }
    static INPUT Key(ushort vk, ushort scan, uint flags) { var i = new INPUT(); i.type = 1; i.u.ki.vk = vk; i.u.ki.scan = scan; i.u.ki.flags = flags; return i; }

    static CursorState GetOrAdd(string id, int x, int y, bool hasXY) {
        if (string.IsNullOrWhiteSpace(id)) id = "1";
        lock (CurLock) {
            CursorState c;
            if (!Cursors.TryGetValue(id, out c)) {
                POINT p; GetCursorPos(out p);
                var b = Screen.PrimaryScreen.Bounds;
                c = new CursorState {
                    Id = id,
                    X = hasXY ? x : (int)Math.Round((p.X - b.Left) / Scale),
                    Y = hasXY ? y : (int)Math.Round((p.Y - b.Top) / Scale),
                    Color = NextColor(ColorSeq++)
                };
                Cursors[id] = c;
            } else if (hasXY) {
                c.X = x; c.Y = y;
            }
            if (OverlayEnabled && Cursors.Count >= 1) CursorOverlay.EnsureVisible(true);
            return c;
        }
    }

    public static void Spawn(string id, int x, int y, bool hasXY) {
        GetOrAdd(id, x, y, hasXY);
        CursorOverlay.RefreshNow();
    }

    public static CursorState[] SnapshotCursors() {
        lock (CurLock) { return Cursors.Values.ToArray(); }
    }

    public static string ListCursors() {
        var list = SnapshotCursors();
        if (list.Length == 0) return "1:" + Cursor();
        if (list.Length > 24) return list.Length + " cursors (" + string.Join(" ", list.Take(12).Select(c => c.Id + ":" + c.X + "," + c.Y)) + " ...)";
        return string.Join(" ", list.Select(c => c.Id + ":" + c.X + "," + c.Y));
    }

    public static void ClearCursors() {
        lock (CurLock) { Cursors.Clear(); ColorSeq = 0; }
        CursorOverlay.EnsureVisible(false);
    }

    public static void RemoveCursor(string id) {
        lock (CurLock) { Cursors.Remove(id); if (Cursors.Count == 0) CursorOverlay.EnsureVisible(false); }
        CursorOverlay.RefreshNow();
    }

    public static void DrawCursorArrow(Graphics g, int cx, int cy, string label, Color color, Font font, float scale) {
        float s = Math.Max(0.9f, scale);
        var pts = new PointF[] {
            new PointF(cx, cy),
            new PointF(cx, cy + 18f * s),
            new PointF(cx + 4.8f * s, cy + 13.8f * s),
            new PointF(cx + 8.5f * s, cy + 20.5f * s),
            new PointF(cx + 11.2f * s, cy + 19.0f * s),
            new PointF(cx + 7.5f * s, cy + 12.5f * s),
            new PointF(cx + 13.2f * s, cy + 12.2f * s)
        };
        using (var fill = new SolidBrush(color))
        using (var outline = new Pen(Color.FromArgb(240, 18, 18, 18), Math.Max(1.6f, 1.8f * s))) {
            outline.LineJoin = LineJoin.Round;
            g.FillPolygon(fill, pts);
            g.DrawPolygon(outline, pts);
        }
        if (!string.IsNullOrEmpty(label)) {
            var sz = g.MeasureString(label, font);
            float lx = cx + 14f * s, ly = cy + 10f * s;
            using (var bg = new SolidBrush(Color.FromArgb(225, 22, 21, 20)))
            using (var pen = new Pen(color, Math.Max(1.3f, 1.4f * s)))
            using (var fg = new SolidBrush(color)) {
                g.FillRectangle(bg, lx - 2, ly - 1, sz.Width + 4, sz.Height + 1);
                g.DrawRectangle(pen, lx - 2, ly - 1, sz.Width + 4, sz.Height + 1);
                g.DrawString(label, font, fg, lx, ly);
            }
        }
    }

    public static string Shot(int maxWidth, int quality, int rx, int ry, int rw, int rh) {
        var b = Screen.PrimaryScreen.Bounds;
        Scale = b.Width > maxWidth ? (double)b.Width / maxWidth : 1.0;
        int sx = b.Left, sy = b.Top, sw = b.Width, sh = b.Height;
        bool cropped = rw > 0 && rh > 0;
        if (cropped) {
            sx = b.Left + Math.Max(0, Math.Min(b.Width - 16, (int)Math.Round(rx * Scale)));
            sy = b.Top + Math.Max(0, Math.Min(b.Height - 16, (int)Math.Round(ry * Scale)));
            sw = Math.Max(16, Math.Min(b.Right - sx, (int)Math.Round(rw * Scale)));
            sh = Math.Max(16, Math.Min(b.Bottom - sy, (int)Math.Round(rh * Scale)));
        }
        using (var full = new Bitmap(sw, sh, PixelFormat.Format24bppRgb)) {
            using (var g = Graphics.FromImage(full)) {
                g.CopyFromScreen(sx, sy, 0, 0, new Size(sw, sh));
                g.SmoothingMode = SmoothingMode.AntiAlias;
                var list = SnapshotCursors();
                float th = Math.Max(1f, (float)(b.Width / 1280.0));
                using (var font = new Font("Segoe UI", Math.Max(8.5f, 9.5f * th), FontStyle.Bold)) {
                    if (list.Length > 0) {
                        foreach (var c in list) {
                            int cx = (int)Math.Round(c.X * Scale) + b.Left - sx;
                            int cy = (int)Math.Round(c.Y * Scale) + b.Top - sy;
                            if (cx >= -24 && cy >= -24 && cx <= sw + 24 && cy <= sh + 24)
                                DrawCursorArrow(g, cx, cy, c.Id, c.Color, font, th);
                        }
                    } else {
                        POINT p; GetCursorPos(out p);
                        int cx = p.X - sx, cy = p.Y - sy;
                        if (cx >= -24 && cy >= -24 && cx <= sw + 24 && cy <= sh + 24)
                            DrawCursorArrow(g, cx, cy, "", Color.Red, font, th);
                    }
                }
            }
            double outScale = cropped ? (sw > maxWidth ? (double)sw / maxWidth : 1.0) : Scale;
            int w = (int)Math.Round(sw / outScale), h = (int)Math.Round(sh / outScale);
            using (var small = new Bitmap(w, h, PixelFormat.Format24bppRgb)) {
                using (var g = Graphics.FromImage(small)) {
                    g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    g.DrawImage(full, 0, 0, w, h);
                }
                var codec = ImageCodecInfo.GetImageEncoders().First(c => c.MimeType == "image/jpeg");
                var ps = new EncoderParameters(1);
                ps.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)quality);
                using (var ms = new MemoryStream()) {
                    small.Save(ms, codec, ps);
                    return w + "x" + h + ":" + Convert.ToBase64String(ms.ToArray());
                }
            }
        }
    }

    static void MovePhysical(int x, int y, int pauseMs = 20) {
        var b = Screen.PrimaryScreen.Bounds;
        SetCursorPos(b.Left + (int)Math.Round(x * Scale), b.Top + (int)Math.Round(y * Scale));
        if (pauseMs > 0) Thread.Sleep(pauseMs);
    }

    static void ButtonFlags(string button, out uint down, out uint up) {
        down = 2; up = 4;
        if (button == "right") { down = 8; up = 16; }
        else if (button == "middle") { down = 32; up = 64; }
    }

    public static void Move(string id, int x, int y, bool hasXY) {
        var c = GetOrAdd(id, x, y, hasXY);
        MovePhysical(c.X, c.Y);
        CursorOverlay.RefreshNow();
    }
    public static void MouseDown(string id, int x, int y, bool hasXY, string button) {
        var c = GetOrAdd(id, x, y, hasXY);
        MovePhysical(c.X, c.Y);
        uint down, up; ButtonFlags(button, out down, out up);
        Send(new[] { Mouse(down, 0) });
        CursorOverlay.RefreshNow();
    }
    public static void MouseUp(string id, int x, int y, bool hasXY, string button) {
        var c = GetOrAdd(id, x, y, hasXY);
        if (hasXY) MovePhysical(c.X, c.Y);
        uint down, up; ButtonFlags(button, out down, out up);
        Send(new[] { Mouse(up, 0) });
        CursorOverlay.RefreshNow();
    }
    public static void Click(string id, int x, int y, bool hasXY, string button, int count) {
        var c = GetOrAdd(id, x, y, hasXY);
        MovePhysical(c.X, c.Y);
        CursorOverlay.RefreshNow();
        uint down, up; ButtonFlags(button, out down, out up);
        for (int i = 0; i < count; i++) { Send(new[] { Mouse(down, 0), Mouse(up, 0) }); Thread.Sleep(45); }
    }
    public static void Drag(string id, int x, int y, bool hasXY, int x2, int y2, string button) {
        var c = GetOrAdd(id, x, y, hasXY);
        int sx = c.X, sy = c.Y;
        uint down, up; ButtonFlags(button, out down, out up);
        MovePhysical(sx, sy); Send(new[] { Mouse(down, 0) }); Thread.Sleep(55);
        for (int s = 1; s <= 12; s++) {
            int nx = sx + (x2 - sx) * s / 12, ny = sy + (y2 - sy) * s / 12;
            c.X = nx; c.Y = ny;
            MovePhysical(nx, ny, 14);
        }
        Send(new[] { Mouse(up, 0) });
        CursorOverlay.RefreshNow();
    }
    public static void DragPath(string id, int[] xs, int[] ys, int stepMs, string button, bool hold) {
        if (xs == null || xs.Length == 0) return;
        var c = GetOrAdd(id, xs[0], ys[0], true);
        uint down, up; ButtonFlags(button, out down, out up);
        MovePhysical(xs[0], ys[0], 20);
        if (hold) { Send(new[] { Mouse(down, 0) }); Thread.Sleep(40); }
        for (int i = 1; i < xs.Length; i++) {
            c.X = xs[i]; c.Y = ys[i];
            MovePhysical(xs[i], ys[i], Math.Max(4, Math.Min(500, stepMs)));
            if ((i & 3) == 0) CursorOverlay.RefreshNow();
        }
        if (hold) Send(new[] { Mouse(up, 0) });
        CursorOverlay.RefreshNow();
    }
    public static void Scroll(string id, int x, int y, bool hasXY, int notches) {
        if (hasXY || !string.IsNullOrWhiteSpace(id)) {
            var c = GetOrAdd(id, x, y, hasXY);
            MovePhysical(c.X, c.Y);
            CursorOverlay.RefreshNow();
        }
        Send(new[] { Mouse(0x800, unchecked((uint)(-notches * 120))) });
    }
    public static void Type(string text) {
        foreach (char c in text.Replace("\r\n", "\n")) {
            if (c == '\n') { Send(new[] { Key(0x0D, 0, 0), Key(0x0D, 0, 2) }); }
            else { Send(new[] { Key(0, c, 4), Key(0, c, 4 | 2) }); }
            Thread.Sleep(4);
        }
    }
    static ushort Vk(string k) {
        k = (k ?? "").Trim().Trim('[', ']', '"', '\'').ToLowerInvariant();
        switch (k) {
            case "ctrl": case "control": case "lctrl": case "rctrl": case "ctrl_l": case "ctrl_r": case "control_l": case "control_r": return 0x11;
            case "alt": case "lalt": case "ralt": case "alt_l": case "alt_r": return 0x12;
            case "shift": case "lshift": case "rshift": case "shift_l": case "shift_r": return 0x10;
            case "win": case "meta": case "cmd": case "super": case "super_l": return 0x5B;
            case "enter": case "return": case "kp_enter": return 0x0D; case "esc": case "escape": return 0x1B; case "tab": return 0x09;
            case "backspace": return 0x08; case "delete": case "del": return 0x2E; case "insert": return 0x2D;
            case "space": case "spacebar": return 0x20; case "up": return 0x26; case "down": return 0x28; case "left": return 0x25; case "right": return 0x27;
            case "home": return 0x24; case "end": return 0x23; case "pageup": case "pgup": return 0x21; case "pagedown": case "pgdn": return 0x22;
            case "printscreen": return 0x2C; case "capslock": return 0x14;
        }
        if (k.StartsWith("numpad") && k.Length == 7 && k[6] >= '0' && k[6] <= '9') return (ushort)(0x60 + (k[6] - '0'));
        if (k.StartsWith("kp_") && k.Length == 4 && k[3] >= '0' && k[3] <= '9') return (ushort)(0x60 + (k[3] - '0'));
        if (k.Length > 1 && k[0] == 'f') { int n; if (int.TryParse(k.Substring(1), out n) && n >= 1 && n <= 24) return (ushort)(0x6F + n); }
        if (k.Length == 1) {
            char c = char.ToUpperInvariant(k[0]);
            if ((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')) return c;
            switch (c) { case '-': return 0xBD; case '=': return 0xBB; case ',': return 0xBC; case '.': return 0xBE; case '/': return 0xBF; case ';': return 0xBA; case '\'': return 0xDE; case '[': return 0xDB; case ']': return 0xDD; case '\\': return 0xDC; case '`': return 0xC0; }
        }
        throw new ArgumentException("Unknown key: " + k);
    }
    static bool Extended(ushort vk) { return (vk >= 0x21 && vk <= 0x28) || vk == 0x2D || vk == 0x2E || vk == 0x5B; }
    static ushort[] ParseKeys(string raw) {
        return (raw ?? "").Trim().Trim('[', ']').Split(new[] { '+', ',', ' ' }, StringSplitOptions.RemoveEmptyEntries)
            .Select(s => Vk(s)).ToArray();
    }
    public static void KeyDown(string keys) {
        foreach (var v in ParseKeys(keys)) Send(new[] { Key(v, 0, Extended(v) ? 1u : 0u) });
    }
    public static void KeyUp(string keys) {
        var vks = ParseKeys(keys);
        for (int i = vks.Length - 1; i >= 0; i--) Send(new[] { Key(vks[i], 0, (Extended(vks[i]) ? 1u : 0u) | 2u) });
    }
    public static void Keys(string combo) {
        foreach (var chord in (combo ?? "").Trim().Trim('[', ']').ToLowerInvariant().Split(new[] { ' ' }, StringSplitOptions.RemoveEmptyEntries)) {
            var vks = chord.Split(new[] { '+', ',' }, StringSplitOptions.RemoveEmptyEntries).Select(s => Vk(s)).ToArray();
            foreach (var v in vks) Send(new[] { Key(v, 0, Extended(v) ? 1u : 0u) });
            for (int i = vks.Length - 1; i >= 0; i--) Send(new[] { Key(vks[i], 0, (Extended(vks[i]) ? 1u : 0u) | 2) });
            Thread.Sleep(45);
        }
    }
    public static string Cursor() {
        POINT p; GetCursorPos(out p);
        var b = Screen.PrimaryScreen.Bounds;
        return (int)Math.Round((p.X - b.Left) / Scale) + "," + (int)Math.Round((p.Y - b.Top) / Scale);
    }
}
'@
[Desk]::Init()
[Console]::OutputEncoding = [Text.Encoding]::UTF8

function Invoke-Step($c) {
    $hasXY = ($null -ne $c.x) -and ($null -ne $c.y)
    $x = if ($hasXY) { [int]$c.x } else { 0 }
    $y = if ($hasXY) { [int]$c.y } else { 0 }
    $cid = if ($null -ne $c.cursor -and [string]$c.cursor) { [string]$c.cursor } else { '1' }
    $btn = if ($null -ne $c.button -and [string]$c.button) { [string]$c.button } else { 'left' }
    switch ($c.a) {
        'spawn'        { [Desk]::Spawn($cid, $x, $y, $hasXY) }
        'click'        { [Desk]::Click($cid, $x, $y, $hasXY, $btn, 1) }
        'double_click' { [Desk]::Click($cid, $x, $y, $hasXY, $btn, 2) }
        'right_click'  { [Desk]::Click($cid, $x, $y, $hasXY, 'right', 1) }
        'middle_click' { [Desk]::Click($cid, $x, $y, $hasXY, 'middle', 1) }
        'mouse_down'   { [Desk]::MouseDown($cid, $x, $y, $hasXY, $btn) }
        'mouse_up'     { [Desk]::MouseUp($cid, $x, $y, $hasXY, $btn) }
        'move'         { [Desk]::Move($cid, $x, $y, $hasXY) }
        'drag'         { [Desk]::Drag($cid, $x, $y, $hasXY, [int]$c.x2, [int]$c.y2, $btn) }
        'path'         {
            $xs = [int[]]@($c.points | ForEach-Object { [int]$_.x })
            $ys = [int[]]@($c.points | ForEach-Object { [int]$_.y })
            $ms = if ($c.step_ms) { [int]$c.step_ms } else { 16 }
            $hold = if ($null -ne $c.hold) { [bool]$c.hold } else { $true }
            [Desk]::DragPath($cid, $xs, $ys, $ms, $btn, $hold)
        }
        'scroll'       { [Desk]::Scroll($cid, $x, $y, $hasXY, [int]$c.dy) }
        'type'         { [Desk]::Type([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($c.t64))) }
        'key'          { [Desk]::Keys([string]$c.keys) }
        'key_down'     { [Desk]::KeyDown([string]$c.keys) }
        'key_up'       { [Desk]::KeyUp([string]$c.keys) }
        'wait'         { Start-Sleep -Milliseconds ([Math]::Min(10000, [Math]::Max(5, [int]$c.ms))) }
        default        { throw "Unknown action: $($c.a)" }
    }
}

$stdin = [Console]::In
while ($true) {
    $line = $stdin.ReadLine()
    if ($null -eq $line) { break }
    if (-not $line.Trim()) { continue }
    $reply = @{ ok = $true }
    try {
        $c = $line | ConvertFrom-Json
        $reply.id = $c.id
        switch ($c.a) {
            'screenshot' {
                $w = if ($c.w) { [int]$c.w } else { 1024 }
                $q = if ($c.q) { [int]$c.q } else { 68 }
                $cnt = if ($c.count) { [Math]::Min(5, [Math]::Max(1, [int]$c.count)) } else { 1 }
                $iv = if ($c.interval_ms) { [Math]::Min(5000, [Math]::Max(100, [int]$c.interval_ms)) } else { 500 }
                $rx = if ($c.rx) { [int]$c.rx } else { 0 }
                $ry = if ($c.ry) { [int]$c.ry } else { 0 }
                $rw = if ($c.rw) { [int]$c.rw } else { 0 }
                $rh = if ($c.rh) { [int]$c.rh } else { 0 }
                $imgs = @()
                for ($i = 0; $i -lt $cnt; $i++) {
                    if ($i -gt 0) { Start-Sleep -Milliseconds $iv }
                    $imgs += [Desk]::Shot($w, $q, $rx, $ry, $rw, $rh)
                }
                $reply.imgs = $imgs
                $reply.img = $imgs[0]
            }
            'batch' {
                foreach ($s in $c.steps) { Invoke-Step $s }
            }
            'cursors' {
                switch ($c.op) {
                    'spawn' {
                        if ($null -ne $c.items -and $c.items.Count -gt 0) {
                            foreach ($it in $c.items) {
                                $has = ($null -ne $it.x) -and ($null -ne $it.y)
                                [Desk]::Spawn([string]$it.id, $(if ($has) { [int]$it.x } else { 0 }), $(if ($has) { [int]$it.y } else { 0 }), $has)
                            }
                        } elseif ($c.count -and [int]$c.count -gt 0) {
                            $n = [int]$c.count
                            for ($i = 1; $i -le $n; $i++) {
                                [Desk]::Spawn("c$i", 120 + (($i - 1) % 10) * 64, 120 + [int][Math]::Floor(($i - 1) / 10) * 64, $true)
                            }
                        } else {
                            $has = ($null -ne $c.x) -and ($null -ne $c.y)
                            [Desk]::Spawn([string]$c.cursor, $(if ($has) { [int]$c.x } else { 0 }), $(if ($has) { [int]$c.y } else { 0 }), $has)
                        }
                    }
                    'clear'   { [Desk]::ClearCursors() }
                    'remove'  { [Desk]::RemoveCursor([string]$c.cursor) }
                    'overlay' { [Desk]::OverlayEnabled = [bool]$c.enabled; [CursorOverlay]::EnsureVisible([bool]$c.enabled) }
                }
            }
            default { Invoke-Step $c }
        }
        $reply.cursor = [Desk]::Cursor()
        $reply.cursors = [Desk]::ListCursors()
    } catch {
        $reply.ok = $false
        $reply.error = $_.Exception.Message
    }
    [Console]::Out.WriteLine(($reply | ConvertTo-Json -Compress))
    [Console]::Out.Flush()
}
