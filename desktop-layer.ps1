param([string]$Hwnd, [int]$X = 0, [int]$Y = 0, [int]$Width = 0, [int]$Height = 0, [switch]$Detach, [switch]$Raise)
# Attach the widget window to the desktop layer (the window that hosts
# SHELLDLL_DefView - usually Progman, but on some setups a top-level WorkerW).
# A child of the desktop window:
#   - survives Win+D (Show Desktop),
#   - never floats above normal app windows (no always-on-top needed),
#   - can still receive mouse clicks (placed above the icon view).
# Note: it covers desktop icons in its rectangle; inherent to this layer.
# -Raise: keep a window already attached to the desktop layer above SHELLDLL_DefView.
# Used as a fallback when the resident helper is unavailable.
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class DswDesktop {
    [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    public static extern IntPtr FindWindow(string lpClassName, string lpWindowName);
    [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    public static extern IntPtr FindWindowEx(IntPtr parent, IntPtr childAfter, string className, string windowName);
    [DllImport("user32.dll", SetLastError=true)]
    public static extern IntPtr GetDesktopWindow();
    [DllImport("user32.dll", SetLastError=true)]
    public static extern IntPtr SetParent(IntPtr hWndChild, IntPtr hWndNewParent);
    [DllImport("user32.dll", SetLastError=true)]
    public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
    [DllImport("user32.dll", EntryPoint="GetWindowLongPtr", SetLastError=true)]
    public static extern IntPtr GetWindowLongPtr(IntPtr hWnd, int nIndex);
    [DllImport("user32.dll", EntryPoint="SetWindowLongPtr", SetLastError=true)]
    public static extern IntPtr SetWindowLongPtr(IntPtr hWnd, int nIndex, IntPtr dwNewLong);
}
"@
$log = Join-Path $env:TEMP "siyuan-todo-widget-desktop.log"
function Write-Log([string]$text) {
    try {
        $stamp = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss")
        Add-Content -Path $log -Value ("[" + $stamp + "] " + $text)
    } catch {
    }
}
$h = [IntPtr]::new([Int64]$Hwnd)
$GWL_STYLE = -16
$WS_CHILD = 0x40000000
$WS_POPUP = 0x80000000
$SWP_NOACTIVATE = 0x0010
$SWP_NOSIZE = 0x0001
$SWP_NOMOVE = 0x0002
$SWP_ZORDER_TOP = 0

# Fallback for the z-order watchdog: raise an already-attached window inside its
# desktop host (HWND_TOP) without touching position, size or activation.
if ($Raise) {
    [void][DswDesktop]::SetWindowPos($h, [IntPtr]::Zero, 0, 0, 0, 0, ($SWP_NOSIZE -bor $SWP_NOMOVE -bor $SWP_NOACTIVATE))
    Write-Log ("raise hwnd=" + $Hwnd)
    Write-Output "raised"
    exit 0
}

if ($Detach) {
    [void][DswDesktop]::SetParent($h, [IntPtr]::Zero)
    $style = [DswDesktop]::GetWindowLongPtr($h, $GWL_STYLE).ToInt64()
    $newStyle = ($style -band 0x7FFFFFFF) -bor $WS_POPUP
    [void][DswDesktop]::SetWindowLongPtr($h, $GWL_STYLE, [IntPtr]::new($newStyle))
    Write-Log ("detach hwnd=" + $Hwnd)
    Write-Output "detached"
    exit 0
}

# Find the window that hosts SHELLDLL_DefView (the icon layer).
# 1) Progman (classic layout)
# 2) top-level WorkerW (some Win10/11 setups, e.g. with wallpaper tools)
$hostWin = [IntPtr]::Zero
$progman = [DswDesktop]::FindWindow("Progman", $null)
if ($progman -ne [IntPtr]::Zero) {
    $view = [DswDesktop]::FindWindowEx($progman, [IntPtr]::Zero, "SHELLDLL_DefView", $null)
    if ($view -ne [IntPtr]::Zero) {
        $hostWin = $progman
    }
}
if ($hostWin -eq [IntPtr]::Zero) {
    $desktop = [DswDesktop]::GetDesktopWindow()
    $candidate = [DswDesktop]::FindWindowEx($desktop, [IntPtr]::Zero, "WorkerW", $null)
    while ($candidate -ne [IntPtr]::Zero) {
        $sv = [DswDesktop]::FindWindowEx($candidate, [IntPtr]::Zero, "SHELLDLL_DefView", $null)
        if ($sv -ne [IntPtr]::Zero) {
            $hostWin = $candidate
            break
        }
        $candidate = [DswDesktop]::FindWindowEx($desktop, $candidate, "WorkerW", $null)
    }
}
if ($hostWin -eq [IntPtr]::Zero) {
    Write-Log ("fail: no desktop host found hwnd=" + $Hwnd + " progman=" + $progman)
    Write-Output "fail: no desktop host"
    exit 1
}

[void][DswDesktop]::SetParent($h, $hostWin)
$style = [DswDesktop]::GetWindowLongPtr($h, $GWL_STYLE).ToInt64()
$newStyle = ($style -band 0x7FFFFFFF) -bor $WS_CHILD
[void][DswDesktop]::SetWindowLongPtr($h, $GWL_STYLE, [IntPtr]::new($newStyle))
# IMPORTANT: only move (X/Y), never resize. Passing DIP sizes here (from Electron
# getBounds) would fight DPI scaling and make the window grow on every attach.
# HWND_TOP inside the host keeps the widget above the icon view so clicks work.
$SWP_NOSIZE = 0x0001
$SWP_NOACTIVATE = 0x0010
[void][DswDesktop]::SetWindowPos($h, [IntPtr]::Zero, $X, $Y, 0, 0, ($SWP_NOSIZE -bor $SWP_NOACTIVATE))
Write-Log ("attach hwnd=" + $Hwnd + " host=" + $hostWin + " xy=" + $X + "," + $Y + " wh=" + $Width + "x" + $Height)
Write-Output ("ok host=" + $hostWin)
