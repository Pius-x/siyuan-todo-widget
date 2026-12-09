using System;
using System.Runtime.InteropServices;

// Resident helper for the SiYuan todo widget.
// Reads commands from stdin, one per line:
//   ATTACH <hwnd> <x> <y>   -> reparent window to the desktop layer (WorkerW/Progman)
//   DETACH <hwnd>           -> restore as a top-level window
//   CHECKRAISE <hwnd>       -> keep the widget above SHELLDLL_DefView in the desktop layer
//   PING / QUIT
// Responds "OK" or "ERR <reason>". Staying resident makes layer switching ~1ms
// instead of spawning PowerShell (hundreds of ms) on every click.
class Program
{
    [DllImport("user32.dll", CharSet = CharSet.Ansi)]
    private static extern IntPtr FindWindow(string cls, string name);
    [DllImport("user32.dll", CharSet = CharSet.Ansi)]
    private static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string cls, string name);
    [DllImport("user32.dll")]
    private static extern IntPtr GetDesktopWindow();
    [DllImport("user32.dll")]
    private static extern IntPtr SetParent(IntPtr child, IntPtr parent);
    [DllImport("user32.dll")]
    private static extern IntPtr GetParent(IntPtr child);
    [DllImport("user32.dll")]
    private static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
    [DllImport("user32.dll")]
    private static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")]
    private static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll", EntryPoint = "GetWindowLongPtr")]
    private static extern IntPtr GetWindowLongPtr(IntPtr hWnd, int index);
    [DllImport("user32.dll", EntryPoint = "SetWindowLongPtr")]
    private static extern IntPtr SetWindowLongPtr(IntPtr hWnd, int index, IntPtr value);
    [DllImport("user32.dll")]
    private static extern bool IsWindow(IntPtr hWnd);
    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")]
    private static extern bool IsChild(IntPtr parent, IntPtr child);
    [DllImport("user32.dll")]
    private static extern IntPtr ChildWindowFromPointEx(IntPtr parent, POINT pt, uint flags);

    public struct RECT
    {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    public struct POINT
    {
        public int X;
        public int Y;
    }

    private const int GWL_STYLE = -16;
    private const long WS_CHILD = 0x40000000L;
    private const long WS_POPUP = 0x80000000L;
    private const uint SWP_NOSIZE = 0x0001;
    private const uint SWP_NOMOVE = 0x0002;
    private const uint SWP_NOZORDER = 0x0004;
    private const uint SWP_NOACTIVATE = 0x0010;
    private const uint CWP_SKIPINVISIBLE = 0x0001;

    // Reparent while keeping the exact physical rect (position + size).
    // Switching between top-level and desktop-child changes the DPI context;
    // without restoring the rect Windows may resize the window on every switch.
    private static bool SwitchParent(long hwndValue, IntPtr newParent, bool asChild)
    {
        IntPtr h = new IntPtr(hwndValue);
        RECT rect;
        if (!GetWindowRect(h, out rect))
        {
            return false;
        }
        int w = rect.Right - rect.Left;
        int hgt = rect.Bottom - rect.Top;
        if (w <= 0 || hgt <= 0)
        {
            return false;
        }
        SetParent(h, newParent);
        long style = GetWindowLongPtr(h, GWL_STYLE).ToInt64();
        SetWindowLongPtr(h, GWL_STYLE, new IntPtr((style & 0x7FFFFFFFL) | (asChild ? WS_CHILD : WS_POPUP)));
        SetWindowPos(h, IntPtr.Zero, rect.Left, rect.Top, w, hgt, SWP_NOZORDER | SWP_NOACTIVATE);
        return true;
    }

    private static IntPtr FindDesktopHost()
    {
        IntPtr progman = FindWindow("Progman", null);
        if (progman != IntPtr.Zero)
        {
            if (FindWindowEx(progman, IntPtr.Zero, "SHELLDLL_DefView", null) != IntPtr.Zero)
            {
                return progman;
            }
        }
        IntPtr desktop = GetDesktopWindow();
        IntPtr candidate = FindWindowEx(desktop, IntPtr.Zero, "WorkerW", null);
        while (candidate != IntPtr.Zero)
        {
            if (FindWindowEx(candidate, IntPtr.Zero, "SHELLDLL_DefView", null) != IntPtr.Zero)
            {
                return candidate;
            }
            candidate = FindWindowEx(desktop, candidate, "WorkerW", null);
        }
        return IntPtr.Zero;
    }

    /// <summary>
    /// 自检并维持窗口位于桌面层子窗口 z-order 的顶部（SHELLDLL_DefView 之上）。
    /// Win11 24H2 的 shell 在桌面状态变化（如最小化前台窗口导致桌面获焦）时会把
    /// SHELLDLL_DefView 重新置顶，窗口被压到其下方后鼠标点击会被 DefView 吃掉。
    /// 兼容：host 从 Progman 切到 WorkerW（或反向）、explorer 重启导致父窗口失效。
    /// 返回 "OK ..." / "ERR ..."；"OK raised" 表示本次确实重新置顶。
    /// </summary>
    private static string CheckRaise(long hwndValue)
    {
        IntPtr h = new IntPtr(hwndValue);
        if (!IsWindow(h))
        {
            return "ERR invalid-window";
        }
        // 非 WS_CHILD 表示窗口处于顶层输入模式（DETACH 之后），不处理
        if ((GetWindowLongPtr(h, GWL_STYLE).ToInt64() & WS_CHILD) == 0)
        {
            return "OK top-level";
        }
        IntPtr host = FindDesktopHost();
        if (host == IntPtr.Zero)
        {
            return "ERR no-host";
        }
        // 父窗口不是当前 host：原 host 可能已被重建（explorer 重启 / raised desktop 切换），重新挂载
        if (GetParent(h) != host && !SwitchParent(hwndValue, host, true))
        {
            return "ERR reattach";
        }
        if (!IsWindowVisible(h))
        {
            return "OK hidden";
        }
        RECT rect;
        if (!GetWindowRect(h, out rect))
        {
            return "ERR rect";
        }
        int width = rect.Right - rect.Left;
        int height = rect.Bottom - rect.Top;
        if (width <= 0 || height <= 0)
        {
            return "ERR rect";
        }
        POINT center;
        center.X = rect.Left + width / 2;
        center.Y = rect.Top + height / 2;
        // 只检查 host 的直接子窗口：不受桌面上其他顶层应用窗口遮挡的影响
        IntPtr hit = ChildWindowFromPointEx(host, center, CWP_SKIPINVISIBLE);
        if (hit == IntPtr.Zero)
        {
            // 窗口中心不在 host 覆盖范围内（例如被拖到副显示器）
            return "OK outside-host";
        }
        if (hit == h || IsChild(h, hit))
        {
            return "OK intact";
        }
        // 被其他桌面层子窗口（通常是 SHELLDLL_DefView）压住：置顶后复检
        SetWindowPos(h, IntPtr.Zero, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
        hit = ChildWindowFromPointEx(host, center, CWP_SKIPINVISIBLE);
        if (hit == h || IsChild(h, hit))
        {
            return "OK raised";
        }
        return "ERR raise-check";
    }

    private static void Main()
    {
        // Match the Electron window's DPI awareness (per-monitor v2). Otherwise this
        // process (System DPI aware) passes virtualized coordinates to SetWindowPos,
        // and the window is rescaled on every reparent - growing a little each time.
        try
        {
            SetProcessDpiAwarenessContext(new IntPtr(-4)); // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
        }
        catch (Exception)
        {
            try
            {
                SetProcessDPIAware();
            }
            catch (Exception)
            {
            }
        }

        string line;
        while ((line = Console.ReadLine()) != null)
        {
            line = line.Trim();
            if (line.Length == 0)
            {
                continue;
            }
            string[] parts = line.Split(' ');
            string cmd = parts[0].ToUpperInvariant();
            try
            {
                if (cmd == "ATTACH")
                {
                    long hwnd = long.Parse(parts[1]);
                    IntPtr host = FindDesktopHost();
                    if (host == IntPtr.Zero)
                    {
                        Console.WriteLine("ERR no-host");
                        continue;
                    }
                    Console.WriteLine(SwitchParent(hwnd, host, true) ? "OK" : "ERR switch");
                }
                else if (cmd == "DETACH")
                {
                    long hwnd = long.Parse(parts[1]);
                    Console.WriteLine(SwitchParent(hwnd, IntPtr.Zero, false) ? "OK" : "ERR switch");
                }
                else if (cmd == "CHECKRAISE")
                {
                    long hwnd = long.Parse(parts[1]);
                    Console.WriteLine(CheckRaise(hwnd));
                }
                else if (cmd == "PING")
                {
                    Console.WriteLine("OK");
                }
                else if (cmd == "QUIT")
                {
                    break;
                }
                else
                {
                    Console.WriteLine("ERR unknown");
                }
            }
            catch (Exception ex)
            {
                Console.WriteLine("ERR " + ex.Message.Replace('\n', ' ').Replace('\r', ' '));
            }
        }
    }
}
