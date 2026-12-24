# Experiment only. See window.mjs.
param([int]$ProcessId, [string]$What, [string]$A, [string]$B)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing, System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class W {
    public delegate bool EnumProc(IntPtr h, IntPtr l);
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc p, IntPtr l);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr h, StringBuilder b, int n);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr h, StringBuilder b, int n);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int a, out RECT r, int size);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int hh, uint flags);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint x, uint y, uint d, IntPtr e);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    public static string Name(IntPtr h) {
        var c = new StringBuilder(256); GetClassNameW(h, c, 256);
        var t = new StringBuilder(256); GetWindowTextW(h, t, 256);
        return c + " '" + t + "'";
    }
    public static List<IntPtr> Of(uint pid) {
        var found = new List<IntPtr>();
        EnumWindows((h, _) => { uint p; GetWindowThreadProcessId(h, out p); if (p == pid && IsWindowVisible(h)) found.Add(h); return true; }, IntPtr.Zero);
        return found;
    }
    public static RECT Frame(IntPtr h) { RECT r; if (DwmGetWindowAttribute(h, 9, out r, 16) != 0) GetWindowRect(h, out r); return r; }
    public static void Move(IntPtr h, int x, int y) { SetWindowPos(h, IntPtr.Zero, x, y, 0, 0, 0x15); }
    public static void Size(IntPtr h, int w, int height) {
        RECT o, c; GetWindowRect(h, out o); GetClientRect(h, out c);
        SetWindowPos(h, IntPtr.Zero, 0, 0, w + (o.Right - o.Left) - c.Right, height + (o.Bottom - o.Top) - c.Bottom, 0x16);
    }
}
'@
[void][W]::SetProcessDPIAware()
$all = [W]::Of($ProcessId)
if ($all.Count -eq 0) { throw 'no window' }
$main = $all | Sort-Object { $r = [W]::Frame($_); - ($r.Right - $r.Left) * ($r.Bottom - $r.Top) } | Select-Object -First 1
$r = [W]::Frame($main)
$w = $r.Right - $r.Left; $h = $r.Bottom - $r.Top
function Far([string]$n, [int]$size) { if ($n[0] -eq '~') { $size - [int]$n.Substring(1) } else { [int]$n } }
function Front { if ([W]::GetForegroundWindow() -ne $main) { [void][W]::SetForegroundWindow($main); Start-Sleep -Milliseconds 300 } }
switch ($What) {
    'prepare' {
        [W]::Move($main, 60, 40)
        Front
        $s = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
        "screen $($s.Width)x$($s.Height)"
        foreach ($x in $all) { $q = [W]::Frame($x); "$([W]::Name($x)) $($q.Right - $q.Left)x$($q.Bottom - $q.Top)" }
        "in front: $([W]::GetForegroundWindow() -eq $main)"
    }
    'shot' {
        $map = New-Object System.Drawing.Bitmap $w, $h
        $g = [System.Drawing.Graphics]::FromImage($map)
        $g.CopyFromScreen($r.Left, $r.Top, 0, 0, $map.Size)
        $map.Save($A, [System.Drawing.Imaging.ImageFormat]::Png)
    }
    { $_ -in 'click', 'rightclick' } {
        Front
        [void][W]::SetCursorPos($r.Left + (Far $A $w), $r.Top + (Far $B $h))
        Start-Sleep -Milliseconds 150
        $down, $up = if ($What -eq 'click') { 2, 4 } else { 8, 16 }
        [W]::mouse_event($down, 0, 0, 0, [IntPtr]::Zero); Start-Sleep -Milliseconds 60
        [W]::mouse_event($up, 0, 0, 0, [IntPtr]::Zero)
    }
    'type' { [System.Windows.Forms.SendKeys]::SendWait($A) }
    'key' { [System.Windows.Forms.SendKeys]::SendWait(@{ Return = '{ENTER}'; Escape = '{ESC}'; Submit = '^{ENTER}' }[$A]) }
    'resize' {
        [W]::Size($main, $A, $B); Start-Sleep -Milliseconds 700
        $q = [W]::Frame($main); "now $($q.Right - $q.Left)x$($q.Bottom - $q.Top)"
        # Its smallest size is its own to decide, so only a window that did not move is a failure.
        if (($q.Right - $q.Left) -eq $w -and $w -ne $A) { exit 1 }
    }
    'tree' {
        Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
        $lines = New-Object System.Collections.Generic.List[string]
        $script:unnamed = 0
        $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
        function Walk($e, $depth) {
            $c = $e.Current
            $type = $c.ControlType.ProgrammaticName -replace 'ControlType\.', ''
            $lines.Add(('  ' * $depth) + "$type '$($c.Name)' id=$($c.AutomationId)")
            if ($type -in 'Button', 'Edit', 'ComboBox', 'CheckBox' -and -not $c.Name) { $script:unnamed++ }
            $child = $walker.GetFirstChild($e)
            while ($child) { Walk $child ($depth + 1); $child = $walker.GetNextSibling($child) }
        }
        Walk ([System.Windows.Automation.AutomationElement]::FromHandle($main)) 0
        [IO.File]::WriteAllLines($A, $lines)
        "$($lines.Count) accessible nodes, $script:unnamed controls without a name"
    }
}
