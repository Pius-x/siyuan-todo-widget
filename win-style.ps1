param([string]$Hwnd)
# Add WS_EX_TOOLWINDOW to the widget window so Win+D (Show Desktop)
# does not minimize it. Tool windows have no system menu, so the
# shell's "minimize all" pass skips them; together with TOPMOST the
# widget stays visible after Show Desktop (like a desktop gadget).
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class DswWin32 {
    [DllImport("user32.dll", EntryPoint="GetWindowLongPtr", SetLastError=true)]
    public static extern IntPtr GetWindowLongPtr(IntPtr hWnd, int nIndex);
    [DllImport("user32.dll", EntryPoint="SetWindowLongPtr", SetLastError=true)]
    public static extern IntPtr SetWindowLongPtr(IntPtr hWnd, int nIndex, IntPtr dwNewLong);
    [DllImport("user32.dll", SetLastError=true)]
    public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
}
"@
$h = [IntPtr]::new([Int64]$Hwnd)
$GWL_EXSTYLE = -20
$WS_EX_TOOLWINDOW = 0x00000080
$SWP_NOSIZE = 0x0001
$SWP_NOMOVE = 0x0002
$SWP_NOZORDER = 0x0004
$SWP_NOACTIVATE = 0x0010
$SWP_FRAMECHANGED = 0x0020
$style = [DswWin32]::GetWindowLongPtr($h, $GWL_EXSTYLE).ToInt64()
if ($style -eq 0) {
    Write-Output "fail: cannot read exstyle"
    exit 1
}
$newStyle = $style -bor $WS_EX_TOOLWINDOW
[void][DswWin32]::SetWindowLongPtr($h, $GWL_EXSTYLE, [IntPtr]::new($newStyle))
[void][DswWin32]::SetWindowPos($h, [IntPtr]::Zero, 0, 0, 0, 0, ($SWP_NOSIZE -bor $SWP_NOMOVE -bor $SWP_NOZORDER -bor $SWP_NOACTIVATE -bor $SWP_FRAMECHANGED))
Write-Output ("ok " + $newStyle)
