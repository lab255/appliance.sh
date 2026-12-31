# Right-clicks in the main window of a process, in the middle of its width and
# so far down it, from 0 to 1.
param([int]$Of, [double]$Down)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class Win {
    public struct RECT { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint what, uint x, uint y, uint data, UIntPtr extra);
}
'@
[void][Win]::SetProcessDPIAware()
$window = (Get-Process -Id $Of).MainWindowHandle
if ($window -eq 0) { throw 'no window' }
[void][Win]::SetForegroundWindow($window)
$r = New-Object Win+RECT
[void][Win]::GetWindowRect($window, [ref]$r)
[void][Win]::SetCursorPos(($r.Left + $r.Right) / 2, $r.Top + ($r.Bottom - $r.Top) * $Down)
foreach ($what in 0x8, 0x10) {
    Start-Sleep -Milliseconds 200
    [Win]::mouse_event($what, 0, 0, 0, [UIntPtr]::Zero)
}
