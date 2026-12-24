# Experiment only. The hosted runner's screen is smaller than our window.
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
public static class Screen {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] public struct DEVMODE {
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmDeviceName;
        public short dmSpecVersion, dmDriverVersion, dmSize, dmDriverExtra;
        public int dmFields, dmPositionX, dmPositionY, dmDisplayOrientation, dmDisplayFixedOutput;
        public short dmColor, dmDuplex, dmYResolution, dmTTOption, dmCollate;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmFormName;
        public short dmLogPixels;
        public int dmBitsPerPel, dmPelsWidth, dmPelsHeight, dmDisplayFlags, dmDisplayFrequency;
        public int dmICMMethod, dmICMIntent, dmMediaType, dmDitherType, dmReserved1, dmReserved2, dmPanningWidth, dmPanningHeight;
    }
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int EnumDisplaySettingsW(string d, int n, ref DEVMODE m);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int ChangeDisplaySettingsW(ref DEVMODE m, int f);
    public static string Set(int w, int h) {
        var m = new DEVMODE(); m.dmSize = (short)Marshal.SizeOf(m);
        EnumDisplaySettingsW(null, -1, ref m);
        var was = m.dmPelsWidth + "x" + m.dmPelsHeight;
        m.dmPelsWidth = w; m.dmPelsHeight = h; m.dmFields = 0x180000;
        return "screen was " + was + ", change to " + w + "x" + h + " returned " + ChangeDisplaySettingsW(ref m, 0);
    }
}
'@
[Screen]::Set(1920, 1080)
