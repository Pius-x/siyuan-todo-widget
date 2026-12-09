using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

// Resident helper for the SiYuan todo widget.
// Reads commands from stdin, one per line:
//   TOPMOST <hwnd> <0|1>     -> pin the widget above the desktop (1) or drop it back to the desktop layer (0)
//   SHOWDESKTOP <hwnd>       -> report whether the shell is in "show desktop" state (OK 0/1)
//   DIAG <hwnd>              -> read-only diagnostic snapshot (desktop host, z-order, foreground)
//   QUIT
// Pushes event lines on stdout:
//   EVENT FG <class>(0x..)   -> foreground window changed
//   EVENT WIND               -> Win+D pressed (low-level keyboard hook)
//   EVENT REORDER            -> desktop z-order reordered (show-desktop animation finished)
//   HOOK KB ok/fail          -> keyboard hook registration status
class Program
{
    [DllImport("user32.dll", CharSet = CharSet.Ansi)]
    private static extern IntPtr FindWindow(string cls, string name);
    [DllImport("user32.dll", CharSet = CharSet.Ansi)]
    private static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string cls, string name);
    [DllImport("user32.dll")]
    private static extern IntPtr GetDesktopWindow();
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
    [DllImport("user32.dll")]
    private static extern bool IsWindow(IntPtr hWnd);
    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")]
    private static extern IntPtr ChildWindowFromPointEx(IntPtr parent, POINT pt, uint flags);
    [DllImport("user32.dll")]
    private static extern IntPtr GetWindow(IntPtr hWnd, uint cmd);
    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);
    [DllImport("user32.dll")]
    private static extern bool IsIconic(IntPtr hWnd);
    [DllImport("dwmapi.dll")]
    private static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out int value, int size);
    private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll", CharSet = CharSet.Ansi)]
    private static extern int GetClassName(IntPtr hWnd, StringBuilder sb, int max);
    [DllImport("user32.dll")]
    private static extern IntPtr SetWinEventHook(uint eventMin, uint eventMax, IntPtr hmodWinEventProc, WinEventDelegate lpfnWinEventProc, uint idProcess, uint idThread, uint dwFlags);
    [DllImport("user32.dll")]
    private static extern bool UnhookWinEvent(IntPtr hWinEventHook);
    [DllImport("user32.dll")]
    private static extern int GetMessage(out MSG msg, IntPtr hWnd, uint min, uint max);
    [DllImport("user32.dll")]
    private static extern bool TranslateMessage(ref MSG msg);
    [DllImport("user32.dll")]
    private static extern IntPtr DispatchMessage(ref MSG msg);
    [DllImport("user32.dll")]
    private static extern bool PeekMessage(out MSG msg, IntPtr hWnd, uint min, uint max, uint remove);
    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr SetWindowsHookEx(int idHook, LowLevelKeyboardProc lpfn, IntPtr hMod, uint dwThreadId);
    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool UnhookWindowsHookEx(IntPtr hhk);
    [DllImport("user32.dll")]
    private static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")]
    private static extern short GetAsyncKeyState(int vKey);
    [DllImport("kernel32.dll", CharSet = CharSet.Auto)]
    private static extern IntPtr GetModuleHandle(string lpModuleName);

    private delegate void WinEventDelegate(IntPtr hWinEventHook, uint eventType, IntPtr hwnd, int idObject, int idChild, uint dwEventThread, uint dwmsEventTime);
    private delegate IntPtr LowLevelKeyboardProc(int nCode, IntPtr wParam, IntPtr lParam);

    public struct MSG
    {
        public IntPtr hwnd;
        public uint message;
        public IntPtr wParam;
        public IntPtr lParam;
        public uint time;
        public POINT pt;
    }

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
    private const int GWL_EXSTYLE = -20;
    private const long WS_CHILD = 0x40000000L;
    private const long WS_EX_NOREDIRECTIONBITMAP = 0x00200000L;
    private const uint GW_CHILD = 5;
    private const uint GW_HWNDNEXT = 2;
    private const uint EVENT_SYSTEM_FOREGROUND = 0x0003;
    private const uint EVENT_OBJECT_REORDER = 0x8004;
    private const uint WINEVENT_OUTOFCONTEXT = 0x0000;
    private const int WH_KEYBOARD_LL = 13;
    private const int WM_KEYDOWN = 0x0100;
    private const int WM_SYSKEYDOWN = 0x0104;
    private const int VK_LWIN = 0x5B;
    private const int VK_RWIN = 0x5C;
    private const int VK_D = 0x44;
    private const long WS_EX_TOOLWINDOW = 0x00000080L;
    private const int CW_MAX_CLASS = 256;
    private const int DWMWA_CLOAKED = 14;
    private const uint SWP_NOSIZE = 0x0001;
    private const uint SWP_NOMOVE = 0x0002;
    private const uint SWP_NOACTIVATE = 0x0010;
    private const uint CWP_SKIPINVISIBLE = 0x0001;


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
    /// 把窗口提到 z-order 顶部（HWND_TOP，不移动/不激活），并返回它上面紧邻的窗口类名，
    /// 用于 Win+D 后恢复组件在桌面最前（并验证是否真的到了最上层）。
    /// </summary>
    /// <summary>
    /// 临时设置/取消窗口 topmost：Win+D（显示桌面）后桌面会被抬到组件之上，
    /// topmost 让组件回到桌面最前可见；切到其他应用时取消，恢复普通窗口行为。
    /// </summary>
    private static string SetTopMost(long hwndValue, bool topmost)
    {
        IntPtr h = new IntPtr(hwndValue);
        if (!IsWindow(h))
        {
            return "ERR invalid-window";
        }
        if (topmost)
        {
            // HWND_TOPMOST = -1：显示桌面时把组件固定在桌面最前
            SetWindowPos(h, new IntPtr(-1), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
            return "OK";
        }
        // 恢复时既要取消 topmost，也要真正「贴回桌面」：
        // HWND_NOTOPMOST(-2) 只会把窗口放到普通组顶部（仍在应用窗口之上），
        // 再 HWND_BOTTOM(1) 压到普通组底部（仅高于桌面 host），才是贴回桌面层。
        SetWindowPos(h, new IntPtr(-2), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
        SetWindowPos(h, new IntPtr(1), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
        return "OK";
    }

    /// <summary>
    /// 判断当前是否处于「显示桌面」状态（Win+D 后）。
    /// Win+D 不改变前台窗口、也不隐藏应用窗口，只是把桌面 host（Progman/WorkerW）
    /// 在 z-order 中抬到所有应用窗口之上。因此按 z-order 从顶到底扫描（EnumWindows 顺序）：
    ///   - 先遇到可见应用窗口 =&gt; 桌面不在最上（恢复状态）
    ///   - 先遇到桌面 host      =&gt; 桌面在最上（显示桌面状态）
    /// 组件自身跳过；工具窗口/任务栏/任务视图等系统窗口不算应用窗口。
    /// </summary>
    private static string CheckShowDesktop(long hwndValue)
    {
        IntPtr widget = new IntPtr(hwndValue);
        bool sawHost = false;
        bool sawApp = false;
        EnumWindows(delegate (IntPtr h, IntPtr l)
        {
            if (h == widget)
            {
                return true;
            }
            if (!IsWindowVisible(h) || IsIconic(h))
            {
                return true;
            }
            int cloaked = 0;
            DwmGetWindowAttribute(h, DWMWA_CLOAKED, out cloaked, 4);
            if (cloaked != 0)
            {
                return true;
            }
            string cls = ClassName(h);
            if (cls == "Progman" || cls == "WorkerW" || cls == "SHELLDLL_DefView" || cls == "SysListView32")
            {
                sawHost = true;
                return false;   // 桌面 host 到了，其上没有应用窗口
            }
            if (cls == "Shell_TrayWnd" || cls == "Shell_SecondaryTrayWnd" || cls == "Shell_ImmersiveShell"
                || cls == "MultitaskingViewFrame" || cls == "TaskListThumbnailWnd"
                || cls == "TooltipsWindow" || cls == "IME" || cls == "MSCTFIME UI"
                || cls == "ForegroundStaging" || cls == "Windows.UI.Core.CoreWindow")
            {
                return true;
            }
            if ((GetWindowLongPtr(h, GWL_EXSTYLE).ToInt64() & WS_EX_TOOLWINDOW) != 0)
            {
                return true;
            }
            sawApp = true;
            return false;
        }, IntPtr.Zero);
        int show = sawHost && !sawApp ? 1 : 0;
        return "OK " + show;
    }


    private static string ClassName(IntPtr h)
    {
        StringBuilder sb = new StringBuilder(CW_MAX_CLASS);
        GetClassName(h, sb, CW_MAX_CLASS);
        return sb.ToString();
    }

    private static string Hex(long value)
    {
        return "0x" + value.ToString("X");
    }

    /// <summary>
    /// 只读诊断快照：窗口与桌面层的实际关系、z-order、命中归属、前台窗口。
    /// 用于用户复测「最小化后点不动」时一次性拿到定位所需信息（本命令不修改任何窗口）。
    /// </summary>
    private static string CheckDiag(long hwndValue)
    {
        IntPtr h = new IntPtr(hwndValue);
        IntPtr host = FindDesktopHost();
        string hostName = "none";
        long hostVal = 0;
        int raised = 0;
        if (host != IntPtr.Zero)
        {
            hostName = ClassName(host);
            hostVal = host.ToInt64();
            // Win11 24H2 "raised desktop"：Progman 带 WS_EX_NOREDIRECTIONBITMAP
            if (hostName == "Progman" && (GetWindowLongPtr(host, GWL_EXSTYLE).ToInt64() & WS_EX_NOREDIRECTIONBITMAP) != 0)
            {
                raised = 1;
            }
        }
        int parentIsHost = 0;
        int child = 0;
        int visible = 0;
        string rect = "none";
        int widgetZ = -1;
        int defviewZ = -1;
        string hit = "none";
        long hitVal = 0;
        if (IsWindow(h))
        {
            if (host != IntPtr.Zero && GetParent(h) == host)
            {
                parentIsHost = 1;
            }
            child = (GetWindowLongPtr(h, GWL_STYLE).ToInt64() & WS_CHILD) != 0 ? 1 : 0;
            visible = IsWindowVisible(h) ? 1 : 0;
            RECT r;
            if (GetWindowRect(h, out r))
            {
                rect = r.Left + "," + r.Top + "," + r.Right + "," + r.Bottom;
                if (host != IntPtr.Zero)
                {
                    // 在 host 直接子窗口的 z-order 中定位 widget 与 DefView（0=最上）
                    int idx = 0;
                    IntPtr c = GetWindow(host, GW_CHILD);
                    while (c != IntPtr.Zero && idx < 200)
                    {
                        if (c == h)
                        {
                            widgetZ = idx;
                        }
                        if (ClassName(c) == "SHELLDLL_DefView")
                        {
                            defviewZ = idx;
                        }
                        c = GetWindow(c, GW_HWNDNEXT);
                        idx++;
                    }
                    POINT center;
                    center.X = (r.Left + r.Right) / 2;
                    center.Y = (r.Top + r.Bottom) / 2;
                    IntPtr hitH = ChildWindowFromPointEx(host, center, CWP_SKIPINVISIBLE);
                    if (hitH != IntPtr.Zero)
                    {
                        hit = ClassName(hitH);
                        hitVal = hitH.ToInt64();
                    }
                }
            }
        }
        IntPtr fg = GetForegroundWindow();
        string fgName = fg == IntPtr.Zero ? "none" : ClassName(fg);
        return "OK host=" + hostName + "(" + Hex(hostVal) + ")"
            + " raised=" + raised
            + " parentIsHost=" + parentIsHost
            + " child=" + child
            + " visible=" + visible
            + " rect=" + rect
            + " widgetZ=" + (widgetZ >= 0 ? widgetZ.ToString() : "-")
            + " defviewZ=" + (defviewZ >= 0 ? defviewZ.ToString() : "-")
            + " hit=" + hit + "(" + Hex(hitVal) + ")"
            + " fg=" + fgName + "(" + Hex(fg.ToInt64()) + ")";
    }


    /// <summary>
    /// 后台线程：监听前台窗口变化（EVENT_SYSTEM_FOREGROUND）和 Win+D 按键（WH_KEYBOARD_LL）。
    /// Win+D 显示桌面/恢复既不改前台窗口、也不隐藏窗口，前台事件收不到；
    /// 低级键盘钩子是唯一可靠的触发源，推送 "EVENT WIND" 让主进程查询桌面状态。
    /// </summary>
    private static void ForegroundThread()
    {
        // SetWindowsHookEx/SetWinEventHook 之前线程必须已有消息队列，否则事件无法派发
        MSG dummy;
        PeekMessage(out dummy, IntPtr.Zero, 0, 0, 0);

        WinEventDelegate handler = delegate (IntPtr hook, uint eventType, IntPtr hwnd, int idObject, int idChild, uint thread, uint time)
        {
            if (eventType != EVENT_SYSTEM_FOREGROUND)
            {
                return;
            }
            string cls = hwnd == IntPtr.Zero ? "none" : ClassName(hwnd);
            Console.WriteLine("EVENT FG " + cls + "(" + Hex(hwnd.ToInt64()) + ")");
        };
        IntPtr hookHandle = SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, IntPtr.Zero, handler, 0, 0, WINEVENT_OUTOFCONTEXT);

        // Win+D 显示/恢复桌面时系统对「桌面窗口」重排 z-order，触发 EVENT_OBJECT_REORDER。
        // 这是「桌面切换完成」的可靠信号（前台窗口不变、无其他事件），用于触发式响应。
        WinEventDelegate reorderHandler = delegate (IntPtr hook, uint eventType, IntPtr hwnd, int idObject, int idChild, uint thread, uint time)
        {
            if (eventType != EVENT_OBJECT_REORDER)
            {
                return;
            }
            if (hwnd != GetDesktopWindow())
            {
                return;
            }
            int now = Environment.TickCount;
            if (now - _lastReorderTick < 50)
            {
                return;
            }
            _lastReorderTick = now;
            Console.WriteLine("EVENT REORDER");
        };
        IntPtr reorderHook = SetWinEventHook(EVENT_OBJECT_REORDER, EVENT_OBJECT_REORDER, IntPtr.Zero, reorderHandler, 0, 0, WINEVENT_OUTOFCONTEXT);

        _keyboardProc = delegate (int nCode, IntPtr wParam, IntPtr lParam)
        {
            if (nCode >= 0 && (wParam == (IntPtr)WM_KEYDOWN || wParam == (IntPtr)WM_SYSKEYDOWN))
            {
                int vk = Marshal.ReadInt32(lParam);
                if (vk == VK_D)
                {
                    bool winDown = (GetAsyncKeyState(VK_LWIN) & 0x8000) != 0
                        || (GetAsyncKeyState(VK_RWIN) & 0x8000) != 0;
                    if (winDown)
                    {
                        // 钩子回调发生在系统处理 Win+D 之前，主进程收到后要等桌面切换完成再查询
                        Console.WriteLine("EVENT WIND");
                    }
                }
            }
            return CallNextHookEx(_keyboardHook, nCode, wParam, lParam);
        };
        _keyboardHook = SetWindowsHookEx(WH_KEYBOARD_LL, _keyboardProc, GetModuleHandle(null), 0);
        Console.WriteLine(_keyboardHook == IntPtr.Zero
            ? "HOOK KB fail err=" + Marshal.GetLastWin32Error()
            : "HOOK KB ok " + Hex(_keyboardHook.ToInt64()));

        MSG msg;
        while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0)
        {
            TranslateMessage(ref msg);
            DispatchMessage(ref msg);
        }
        if (hookHandle != IntPtr.Zero)
        {
            UnhookWinEvent(hookHandle);
        }
        if (reorderHook != IntPtr.Zero)
        {
            UnhookWinEvent(reorderHook);
        }
        if (_keyboardHook != IntPtr.Zero)
        {
            UnhookWindowsHookEx(_keyboardHook);
            _keyboardHook = IntPtr.Zero;
        }
    }

    // 静态字段防止委托/句柄被 GC（低级钩子注册后必须长期有效）
    private static LowLevelKeyboardProc _keyboardProc;
    private static IntPtr _keyboardHook = IntPtr.Zero;
    private static int _lastReorderTick = 0;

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

        // 后台线程监听前台窗口变化（事件驱动，替代主进程轮询）
        Thread foregroundThread = new Thread(ForegroundThread);
        foregroundThread.IsBackground = true;
        foregroundThread.Start();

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
                if (cmd == "DIAG")
                {
                    long hwnd = long.Parse(parts[1]);
                    Console.WriteLine(CheckDiag(hwnd));
                }
                else if (cmd == "TOPMOST")
                {
                    long hwnd = long.Parse(parts[1]);
                    Console.WriteLine(SetTopMost(hwnd, parts[2] == "1"));
                }
                else if (cmd == "SHOWDESKTOP")
                {
                    long hwnd = long.Parse(parts[1]);
                    Console.WriteLine(CheckShowDesktop(hwnd));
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
