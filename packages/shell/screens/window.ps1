# Copies the main window of a process from the screen into a file.
param([int]$Of, [string]$File)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class Win {
    public struct RECT { public int Left, Top, Right, Bottom; }
    [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int what, out RECT r, int size);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}
'@
[void][Win]::SetProcessDPIAware()
$window = (Get-Process -Id $Of).MainWindowHandle
if ($window -eq 0) { throw 'no window' }
[void][Win]::SetForegroundWindow($window)
Start-Sleep -Milliseconds 200
$r = New-Object Win+RECT
# Its frame as it is seen, without the invisible borders.
[void][Win]::DwmGetWindowAttribute($window, 9, [ref]$r, 16)
$map = New-Object System.Drawing.Bitmap ($r.Right - $r.Left), ($r.Bottom - $r.Top)
[System.Drawing.Graphics]::FromImage($map).CopyFromScreen($r.Left, $r.Top, 0, 0, $map.Size)
$map.Save($File, [System.Drawing.Imaging.ImageFormat]::Png)
