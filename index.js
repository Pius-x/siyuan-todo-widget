/**
 * 桌面待办小组件 — 思源插件入口（CommonJS）
 *
 * 数据来源：思源数据库（属性视图 av）中的任务行。
 *   - 用户在思源里建一个数据库，插件配置「数据库块 ID」
 *   - 插件通过 /api/av/renderAttributeView 读取行，/api/av/setAttributeViewBlockAttr 改状态，
 *     /api/av/addAttributeViewBlocks 添加独立行（isDetached: true）
 *   - 数据落在 data/storage/av/，随思源云同步，移动端原生可看，看板用思源原生数据库看板
 *
 * 窗口：@electron/remote 创建悬浮 BrowserWindow（无边框/透明/不占任务栏）
 *   - 置顶：普通级别，可关闭
 *   - 桌面层：SetParent 到承载 SHELLDLL_DefView 的窗口（WorkerW/Progman），Win+D 后保留
 *   - 桌面层下键盘焦点不可用：输入框聚焦时临时切回顶层（方案 B）
 */
const path = require("path");
const fs = require("fs");
const { Plugin, fetchSyncPost } = require("siyuan");

const PLUGIN_NAME = "siyuan-todo-widget";
const CH = "siyuan-todo-widget";
const CONFIG_KEY = "siyuan-todo-widget:config";
const BOUNDS_KEY = "siyuan-todo-widget:bounds";

const DEFAULT_CONFIG = {
    blockId: "",
    // 轮询固定 30 秒（不再提供配置项）
    interval: 30,
    // 主题：auto=跟随思源，dark=暗色，light=亮色
    theme: "auto",
    alwaysOnTop: false,
    desktopLayer: true,
};

// 桌面层 z-order 维护：Win11 24H2 的 shell 会在桌面状态变化（最小化前台窗口等）
// 时把 SHELLDLL_DefView 重新置顶，窗口被压到其下后点击会被 DefView 吃掉。
// 轮询兜底 + 思源窗口事件触发，双保险。
const Z_ORDER_CHECK_INTERVAL = 1000;
const Z_ORDER_RAISE_DELAYS = [120, 500, 1500];

/** 读取思源当前外观模式（dark / light） */
function currentSiyuanTheme() {
    try {
        const attr = document.documentElement.getAttribute("data-theme-mode");
        if (attr === "dark" || attr === "light") {
            return attr;
        }
    } catch (e) {
        // 忽略
    }
    try {
        const appearance = window.siyuan && window.siyuan.config && window.siyuan.config.appearance;
        if (appearance && Number(appearance.mode) === 1) {
            return "light";
        }
    } catch (e) {
        // 忽略
    }
    return "dark";
}

/** 根据配置解析实际主题：auto 跟随思源，否则用配置值 */
function resolveTheme(configTheme) {
    if (configTheme === "dark" || configTheme === "light") {
        return configTheme;
    }
    return currentSiyuanTheme();
}

const STATUS_KEY_NAME = "状态";
const STATUS_DONE = "已完成";
const STATUS_CANCELLED = "已取消";
const STATUS_TODO = "待处理";

// 状态/优先级选项的展示颜色（思源色板：1红 2橙 3蓝 4绿 5中性 6主题色）
const STATUS_COLORS = {
    "待处理": "3",
    "进行中": "6",
    "延迟": "2",
    "已完成": "4",
    "已取消": "5",
};
const PRIORITY_COLORS = {
    "高": "1",
    "中": "2",
    "低": "5",
};
// 数据库任务字段（按期望顺序；主键=标题，内置，排第一）
const REQUIRED_FIELDS = [
    {name: "状态", type: "select"},
    {name: "优先级", type: "select"},
    {name: "截止日期", type: "date"},
    {name: "内容", type: "text"},
    {name: "创建时间", type: "created"},
    {name: "更新时间", type: "updated"},
];

// 未配置数据库时展示的演示任务（不写入任何数据）
const DEMO_TASKS = [
    {id: "demo-1", text: "整理本周工作周报", status: STATUS_TODO},
    {id: "demo-2", text: "阅读《设计模式》第 3 章", status: STATUS_TODO},
    {id: "demo-3", text: "准备项目评审材料", status: STATUS_TODO},
    {id: "demo-4", text: "回复客户邮件", status: STATUS_TODO},
    {id: "demo-5", text: "整理会议纪要", status: STATUS_TODO},
    {id: "demo-6", text: "更新团队文档", status: STATUS_TODO},
    {id: "demo-7", text: "规划下周任务", status: STATUS_TODO},
];

function configPath() {
    return path.join(window.siyuan.config.system.workspaceDir, "data", "storage", "petal", PLUGIN_NAME, "config.json");
}

function boundsPath() {
    return path.join(window.siyuan.config.system.workspaceDir, "data", "storage", "petal", PLUGIN_NAME, "bounds.json");
}

function loadConfig() {
    // 1. 优先读插件文件（跨重启持久化）
    try {
        const raw = fs.readFileSync(configPath(), "utf8");
        const config = {...DEFAULT_CONFIG, ...JSON.parse(raw)};
        config.desktopLayer = true;
        config.alwaysOnTop = false;
        // 轮询固定 30 秒（旧配置里的 interval 不再生效）
        config.interval = DEFAULT_CONFIG.interval;
        return config;
    } catch (e) {
        // 继续尝试旧配置
    }
    // 2. 迁移旧 localStorage 配置
    try {
        const raw = window.localStorage.getItem(CONFIG_KEY);
        if (raw) {
            const config = {...DEFAULT_CONFIG, ...JSON.parse(raw)};
            config.desktopLayer = true;
            config.alwaysOnTop = false;
            config.interval = DEFAULT_CONFIG.interval;
            saveConfig(config);
            return config;
        }
    } catch (e) {
        // 配置损坏时回退默认值
    }
    return {...DEFAULT_CONFIG};
}

function saveConfig(config) {
    try {
        fs.mkdirSync(path.dirname(configPath()), {recursive: true});
        fs.writeFileSync(configPath(), JSON.stringify(config, null, 2), "utf8");
    } catch (e) {
        // 忽略
    }
    try {
        window.localStorage.setItem(CONFIG_KEY, JSON.stringify(config));
    } catch (e) {
        // 忽略
    }
}

function loadBounds() {
    try {
        return JSON.parse(fs.readFileSync(boundsPath(), "utf8"));
    } catch (e) {
        // 迁移旧 localStorage
    }
    try {
        return JSON.parse(window.localStorage.getItem(BOUNDS_KEY) || "null");
    } catch (e) {
        return null;
    }
}

function saveBoundsData(data) {
    try {
        fs.mkdirSync(path.dirname(boundsPath()), {recursive: true});
        fs.writeFileSync(boundsPath(), JSON.stringify(data, null, 2), "utf8");
    } catch (e) {
        // 忽略
    }
    try {
        window.localStorage.setItem(BOUNDS_KEY, JSON.stringify(data));
    } catch (e) {
        // 忽略
    }
}

/** 生成思源节点 ID：14 位时间戳 + "-" + 7 位小写字母数字 */
function newNodeID() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const ts = String(d.getFullYear()) + pad(d.getMonth() + 1) + pad(d.getDate()) +
        pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
    const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
    let rand = "";
    for (let i = 0; i < 7; i++) {
        rand += chars[Math.floor(Math.random() * chars.length)];
    }
    return ts + "-" + rand;
}

/** select / mSelect 值转文本 */
function statusText(value) {
    if (!value) {
        return "";
    }
    if (Array.isArray(value.mSelect) && value.mSelect.length) {
        return String(value.mSelect[0].content || "");
    }
    if (value.select && value.select.content) {
        return String(value.select.content);
    }
    return "";
}

/** text 值转文本 */
function textValue(value) {
    if (value && value.text && value.text.content != null) {
        return String(value.text.content);
    }
    return "";
}

/** date 值转毫秒时间戳（空返回 null） */
function dateValue(value) {
    if (value && value.date && value.date.isNotEmpty && value.date.content) {
        return Number(value.date.content);
    }
    return null;
}

/** 在 .sy 节点树中递归查找数据库块对应的 AttributeViewID */
function findAttributeViewID(node, blockId) {
    if (!node || typeof node !== "object") {
        return null;
    }
    if (node.ID === blockId && node.AttributeViewID) {
        return String(node.AttributeViewID);
    }
    const children = Array.isArray(node.Children) ? node.Children : [];
    for (const child of children) {
        const found = findAttributeViewID(child, blockId);
        if (found) {
            return found;
        }
    }
    return null;
}

class TodoWidgetPlugin extends Plugin {
    onload() {
        this.config = loadConfig();
        this.win = null;
        this.pollTimer = null;
        this.demoTasks = DEMO_TASKS.map((task) => ({...task}));
        this.inputTopLevel = false;
        this.inputSwitching = false;
        this.pendingTopLevel = undefined;
        this.fieldsInitialized = false;
        this.fieldIds = {};
        this.lastBounds = null;
        this.resizeSaveTimer = null;
        this.moveSaveTimer = null;
        this.targetSize = null;
        this.avCache = null;
        this.helper = null;
        this.helperQueue = null;
        this.zOrderTimer = null;
        this.zOrderChecking = false;
        this.zOrderFailAt = 0;
        this.zOrderPsAt = 0;
        this.zOrderRaisedAt = 0;
        this.helperRetryAt = 0;
        this.raiseTimers = new Set();
        this.siyuanWindowBindings = [];
        this.siyuanWindowCreatedHandler = null;

        this.remote = require("@electron/remote");
        this.electronMain = this.remote.require("electron");

        this.registerIpc();
        this.startHelper();
        this.createWindow();
        this.startZOrderWatch();
        this.watchSiyuanWindows();
        const topBarElement = this.addTopBar({
            icon: "iconList",
            title: "桌面待办",
            position: "right",
            callback: () => this.showWindow(),
        });
        // 立即替换（同一帧内完成，避免先闪一下内置列表图标）；再延迟幂等兜底一次
        this.applyTopBarIcon(topBarElement);
        setTimeout(() => this.applyTopBarIcon(topBarElement), 300);
        this.startPolling();
    }

    onunload() {
        this.stopPolling();
        this.stopZOrderWatch();
        this.unwatchSiyuanWindows();
        this.unregisterIpc();
        if (this.win && !this.win.isDestroyed()) {
            this.win.close();
        }
        this.win = null;
        if (this.helper) {
            try {
                this.helper.stdin.write("QUIT\n");
                this.helper.kill();
            } catch (e) {
                // 忽略
            }
            this.helper = null;
        }
        // 清理 %TEMP% 里的 helper 副本（进程刚 kill，失败就留给下次启动清理）
        if (this.helperTempPath) {
            try {
                fs.unlinkSync(this.helperTempPath);
            } catch (e) {
                // 忽略
            }
            this.helperTempPath = null;
        }
    }

    /** 顶栏图标替换为插件自己的图标样式（与「已下载」图标同款：蓝勾 + 三条线） */
    applyTopBarIcon(element) {
        let button = element;
        if (!button || typeof button.querySelector !== "function") {
            // 部分版本 addTopBar 无返回值：按 aria-label 找顶栏按钮
            button = document.querySelector('button[aria-label="桌面待办"]');
        }
        if (!button) {
            return;
        }
        try {
            if (!button.querySelector(".todowidget-topbar-icon")) {
                if (getComputedStyle(button).position === "static") {
                    button.style.position = "relative";
                }
                // 勾固定蓝色（与插件图标一致），三条线用 currentColor 跟随思源主题
                const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
                icon.setAttribute("viewBox", "0 0 16 16");
                icon.setAttribute("class", "todowidget-topbar-icon");
                icon.style.cssText =
                    "position:absolute;left:50%;top:50%;width:16px;height:16px;" +
                    "transform:translate(-50%,-50%);pointer-events:none;";
                icon.innerHTML =
                    '<g fill="none" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.7">' +
                    '<path d="M1.4 6.0 L3.7 8.3 L7.2 3.2" stroke="#4d9fff"/>' +
                    '<path d="M9.3 3.4 H15.2" stroke="currentColor"/>' +
                    '<path d="M9.3 7.9 H15.2" stroke="currentColor"/>' +
                    '<path d="M9.3 12.4 H15.2" stroke="currentColor"/>' +
                    "</g>";
                button.appendChild(icon);
            }
            const originalSvg = button.querySelector("svg:not(.todowidget-topbar-icon)");
            if (originalSvg) {
                // 保留 svg 的占位（不能 display:none，否则按钮宽度会比其他顶栏按钮窄）
                originalSvg.style.opacity = "0";
            }
        } catch (e) {
            this.debugLog("topbar icon error " + String((e && e.message) || e));
        }
    }

    createWindow() {
        const {BrowserWindow, screen} = this.electronMain;
        const minWidth = 320;
        const minHeight = 400;
        let width = 380;
        let height = 620;
        let x;
        let y;
        try {
            const saved = loadBounds();
            if (saved) {
                if (Number.isFinite(saved.width)) {
                    width = Math.max(minWidth, saved.width);
                }
                if (Number.isFinite(saved.height)) {
                    height = Math.max(minHeight, saved.height);
                }
                if (Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
                    x = saved.x;
                    y = saved.y;
                }
            }
            // 尺寸上限：防止历史漂移把窗口记忆成超大尺寸
            try {
                const areaSize = screen.getPrimaryDisplay().workAreaSize;
                width = Math.min(width, Math.round(areaSize.width * 0.8));
                height = Math.min(height, Math.round(areaSize.height * 0.8));
            } catch (e) {
                // 忽略
            }
        } catch (e) {
            // 位置记忆损坏时回退默认位置
        }
        if (x === undefined) {
            try {
                const area = screen.getPrimaryDisplay().workArea;
                x = area.x + area.width - width - 24;
                y = area.y + 80;
            } catch (e) {
                x = 100;
                y = 100;
            }
        }

        const alwaysOnTop = this.config.desktopLayer ? false : this.config.alwaysOnTop !== false;
        const win = new BrowserWindow({
            width,
            height,
            x,
            y,
            minWidth,
            minHeight,
            frame: false,
            transparent: true,
            resizable: true,
            alwaysOnTop,
            skipTaskbar: true,
            hasShadow: false,
            show: false,
            webPreferences: {
                nodeIntegration: true,
                contextIsolation: false,
                backgroundThrottling: false,
            },
        });
        win.setAlwaysOnTop(alwaysOnTop);
        // 记住目标尺寸：提权/拖动/轮询后用它强制校正，避免 DIP/物理换算漂移
        this.targetSize = {width, height};
        this.win = win;

        win.on("moved", () => {
            clearTimeout(this.moveSaveTimer);
            this.moveSaveTimer = setTimeout(() => this.saveBounds(), 300);
        });
        win.on("resized", () => {
            clearTimeout(this.resizeSaveTimer);
            this.resizeSaveTimer = setTimeout(() => {
                if (this.win && !this.win.isDestroyed()) {
                    const current = this.win.getBounds();
                    this.targetSize = {width: current.width, height: current.height};
                }
                this.saveBounds();
            }, 600);
        });
        win.on("blur", () => {
            // 点击其他软件/桌面 → 立即挂回桌面层（仅桌面层模式且当前在顶层时）
            if (this.config.desktopLayer && this.inputTopLevel) {
                this.setTopLevelMode(false);
            }
        });
        win.on("closed", () => {
            if (this.win === win) {
                this.win = null;
            }
        });
        win.webContents.on("did-finish-load", () => this.pushState());
        win.once("ready-to-show", () => {
            if (!win.isDestroyed()) {
                win.showInactive();
                // 启动时同样提权到顶层（用户点击其他软件后会自然挂回桌面层）
                this.setTopLevelMode(true);
            }
        });

        try {
            const htmlPath = path.join(window.siyuan.config.system.workspaceDir, "data", "plugins", PLUGIN_NAME, "widget.html");
            const html = fs.readFileSync(htmlPath, "utf8");
            win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html));
        } catch (e) {
            win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(
                "<html><body style='background:#1e1f24;color:#eee;font-family:sans-serif;padding:20px'>" +
                "加载 widget.html 失败：" + String(e && e.message || e) + "</body></html>"
            ));
        }
        this.applyToolWindowStyle();
        if (this.config.desktopLayer) {
            this.applyDesktopLayer(true);
        }
    }

    saveBounds() {
        if (!this.win || this.win.isDestroyed()) {
            return;
        }
        try {
            const bounds = this.win.getBounds();
            const prev = this.lastBounds;
            if (prev && prev.x === bounds.x && prev.y === bounds.y &&
                prev.width === bounds.width && prev.height === bounds.height) {
                return;
            }
            this.lastBounds = {
                x: bounds.x,
                y: bounds.y,
                width: bounds.width,
                height: bounds.height,
            };
            saveBoundsData(this.lastBounds);
        } catch (e) {
            // 忽略
        }
    }

    /** 强制恢复到用户设定的目标尺寸（仅顶层窗口时校正，子窗口坐标系不同） */
    enforceSize() {
        if (!this.win || this.win.isDestroyed() || !this.targetSize) {
            return;
        }
        if (this.config.desktopLayer && !this.inputTopLevel) {
            return;
        }
        const bounds = this.win.getBounds();
        if (bounds.width === this.targetSize.width && bounds.height === this.targetSize.height) {
            return;
        }
        this.win.setBounds({
            x: bounds.x,
            y: bounds.y,
            width: this.targetSize.width,
            height: this.targetSize.height,
        });
    }

    showWindow() {
        if (!this.win || this.win.isDestroyed()) {
            this.createWindow();
            return;
        }
        this.win.show();
        this.win.focus();
        // 顶栏图标唤出时同样提权到顶层
        this.setTopLevelMode(true);
        this.pushState();
    }

    getHwnd(win) {
        const handle = win.getNativeWindowHandle();
        return handle.length >= 8
            ? handle.readBigUInt64LE(0).toString()
            : String(handle.readUInt32LE(0));
    }

    applyToolWindowStyle() {
        if (!this.win || this.win.isDestroyed()) {
            return;
        }
        try {
            const hwnd = this.getHwnd(this.win);
            const scriptPath = path.join(window.siyuan.config.system.workspaceDir, "data", "plugins", PLUGIN_NAME, "win-style.ps1");
            const {execFile} = require("child_process");
            execFile("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath, "-Hwnd", hwnd],
                {windowsHide: true}, () => {
                    // 补丁失败不影响主功能
                });
        } catch (e) {
            // 忽略
        }
    }

    /**
     * 启动常驻 helper（SetParent 切换 ~1ms）。
     * 注意：Windows 上运行中的 exe 会锁定自身文件，若直接从插件目录 spawn，
     * 卸载插件时目录会因 exe 被占用而删不掉（残留文件）。所以先复制到 %TEMP% 再运行。
     */
    startHelper() {
        try {
            const exePath = path.join(window.siyuan.config.system.workspaceDir, "data", "plugins", PLUGIN_NAME, "siyuan-todo-helper.exe");
            if (!fs.existsSync(exePath)) {
                this.helper = null;
                return;
            }
            const os = require("os");
            const tempDir = os.tmpdir();
            // 清理上次会话残留的 helper 副本（被占用的跳过，不影响本次）
            try {
                for (const name of fs.readdirSync(tempDir)) {
                    if (name.indexOf("siyuan-todo-helper-") === 0 && name.endsWith(".exe")) {
                        try {
                            fs.unlinkSync(path.join(tempDir, name));
                        } catch (e) {
                            // 旧进程仍占用，忽略
                        }
                    }
                }
            } catch (e) {
                // 目录不可读时忽略
            }
            const mainPid = this.remote && this.remote.process ? this.remote.process.pid : process.pid;
            const runExe = path.join(tempDir, "siyuan-todo-helper-" + mainPid + ".exe");
            fs.copyFileSync(exePath, runExe);
            const {spawn} = require("child_process");
            const helper = spawn(runExe, [], {windowsHide: true});
            this.helperTempPath = runExe;
            helper.on("error", () => {
                if (this.helper === helper) {
                    this.helper = null;
                }
            });
            helper.on("exit", () => {
                if (this.helper === helper) {
                    this.helper = null;
                }
            });
            this.helper = helper;
        } catch (e) {
            this.helper = null;
        }
    }

    /** 串行发送命令给 helper，等待 OK/ERR；onResponse 可选，用于读取 helper 的具体返回文本 */
    helperCommand(cmd, onResponse) {
        const run = () => new Promise((resolve) => {
            if (!this.helper) {
                this.startHelper();
            }
            const helper = this.helper;
            if (!helper) {
                resolve(false);
                return;
            }
            let done = false;
            let buffer = "";
            const finish = (ok) => {
                if (done) {
                    return;
                }
                done = true;
                clearTimeout(timer);
                helper.stdout.removeListener("data", onData);
                resolve(ok);
                if (onResponse) {
                    try {
                        onResponse(ok, buffer);
                    } catch (e) {
                        // 回调异常不影响队列
                    }
                }
            };
            const onData = (data) => {
                buffer += String(data);
                if (buffer.indexOf("OK") >= 0) {
                    finish(true);
                } else if (buffer.indexOf("ERR") >= 0) {
                    finish(false);
                }
            };
            const timer = setTimeout(() => finish(false), 1500);
            helper.stdout.on("data", onData);
            try {
                helper.stdin.write(cmd + "\n");
            } catch (e) {
                finish(false);
            }
        });
        this.helperQueue = (this.helperQueue || Promise.resolve()).then(run, run);
        return this.helperQueue;
    }

    async applyDesktopLayer(enable) {
        if (!this.win || this.win.isDestroyed()) {
            return false;
        }
        const hwnd = this.getHwnd(this.win);
        // 优先：常驻 helper（helper 自行保持切换前后的物理矩形，避免 DPI 漂移）
        if (enable) {
            const ok = await this.helperCommand("ATTACH " + hwnd);
            if (ok) {
                this.win.setAlwaysOnTop(false);
                return true;
            }
        } else {
            const ok = await this.helperCommand("DETACH " + hwnd);
            if (ok) {
                return true;
            }
        }
        // 兜底：PowerShell 脚本（helper 不可用时）
        return new Promise((resolve) => {
            try {
                const scriptPath = path.join(window.siyuan.config.system.workspaceDir, "data", "plugins", PLUGIN_NAME, "desktop-layer.ps1");
                const args = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath, "-Hwnd", hwnd];
                if (enable) {
                    const bounds = this.win.getBounds();
                    args.push("-X", String(bounds.x), "-Y", String(bounds.y),
                        "-Width", String(bounds.width), "-Height", String(bounds.height));
                    this.win.setAlwaysOnTop(false);
                } else {
                    args.push("-Detach");
                }
                const {execFile} = require("child_process");
                execFile("powershell.exe", args, {windowsHide: true}, () => resolve(true));
            } catch (e) {
                resolve(false);
            }
        });
    }

    /**
     * 方案 B：桌面层下键盘焦点不可用（跨进程子窗口限制）。
     * 输入框聚焦时临时 detach 成顶层窗口，失焦后挂回桌面层。
     */
    /**
     * 触发式层级切换（桌面层模式）：
     * - 点击窗口（子窗口 pointerdown）→ 立即 detach 到顶层，可输入且置顶
     * - 窗口失焦（点击其他软件）→ 立即挂回桌面层
     * - inputSwitching 锁 + pendingTopLevel 处理并发请求，无延迟冷却
     */
    async setTopLevelMode(want) {
        if (!this.config.desktopLayer || !this.win || this.win.isDestroyed()) {
            return true;
        }
        const target = Boolean(want);
        if (this.inputSwitching) {
            this.pendingTopLevel = target;
            return true;
        }
        if (target === this.inputTopLevel) {
            return true;
        }
        this.inputSwitching = true;
        const startedAt = Date.now();
        try {
            if (target) {
                await this.applyDesktopLayer(false);
                if (!this.win || this.win.isDestroyed()) {
                    return true;
                }
                this.win.setAlwaysOnTop(true);
                this.win.show();
                this.win.focus();
                this.win.webContents.focus();
                // 层级切换会重置输入框焦点：立即恢复一次（尽量缩短丢字窗口），100ms 后补一次兜底
                const restoreFocus = () => {
                    try {
                        if (this.win && !this.win.isDestroyed()) {
                            this.win.webContents.send(CH + ":focus-input");
                        }
                    } catch (e) {
                        // 忽略
                    }
                };
                restoreFocus();
                setTimeout(restoreFocus, 100);
                // 强制恢复目标尺寸（DPI 上下文切换可能改动尺寸，二次校正兜底）
                setTimeout(() => this.enforceSize(), 50);
                setTimeout(() => this.enforceSize(), 250);
                this.win.webContents.focus();
            } else {
                this.win.setAlwaysOnTop(false);
                await this.applyDesktopLayer(true);
            }
            this.inputTopLevel = target;
            if (!target) {
                // 刚挂回桌面层：shell 可能随即重排 z-order，立即安排几次置顶
                this.scheduleRaise();
            } else {
                // 记录「点击 → 窗口可输入」的耗时，用于定位最小化后马上输入时的丢字窗口
                this.debugLog("input mode on: " + (Date.now() - startedAt) + "ms");
            }
        } finally {
            this.inputSwitching = false;
            if (this.pendingTopLevel !== undefined && this.pendingTopLevel !== this.inputTopLevel) {
                const next = this.pendingTopLevel;
                this.pendingTopLevel = undefined;
                this.setTopLevelMode(next);
            } else {
                this.pendingTopLevel = undefined;
            }
        }
        return true;
    }

    /**
     * 桌面层 z-order 看门狗。
     * Win11 24H2 的 shell 在桌面状态变化（最小化前台窗口、点桌面、Win+D 等）后会把
     * SHELLDLL_DefView 重新置顶；widget 被压到其下后，鼠标点击会被 DefView 吃掉，
     * 渲染进程收不到 pointerdown，表现为「窗口看得见但完全点不动」。
     * 这里用「1 秒轮询 + 思源窗口事件触发」两层兜底，让 helper 自检并重新置顶。
     */
    startZOrderWatch() {
        this.stopZOrderWatch();
        this.zOrderTimer = setInterval(() => this.checkRaise(), Z_ORDER_CHECK_INTERVAL);
    }

    stopZOrderWatch() {
        if (this.zOrderTimer) {
            clearInterval(this.zOrderTimer);
            this.zOrderTimer = null;
        }
        if (this.raiseTimers) {
            for (const timer of this.raiseTimers) {
                clearTimeout(timer);
            }
            this.raiseTimers.clear();
        }
        this.zOrderChecking = false;
    }

    /** 只有「桌面层 attach 状态 + 窗口可见」才需要维护；顶层输入模式/隐藏时跳过 */
    canCheckRaise() {
        if (!this.config.desktopLayer || !this.win || this.win.isDestroyed()) {
            return false;
        }
        if (this.inputTopLevel || this.inputSwitching) {
            return false;
        }
        return this.win.isVisible();
    }

    checkRaise() {
        if (!this.canCheckRaise()) {
            return;
        }
        // 上一次还没回来就跳过：helper 无响应时避免队列无限积压
        if (this.zOrderChecking) {
            return;
        }
        let hwnd;
        try {
            hwnd = this.getHwnd(this.win);
        } catch (e) {
            return;
        }
        // helper 不可用时：低频尝试重启，同时用 PowerShell 兜底置顶
        if (!this.helper) {
            this.tryRestartHelper();
            this.checkRaiseViaPowerShell(hwnd);
            return;
        }
        this.zOrderChecking = true;
        this.helperCommand("CHECKRAISE " + hwnd, (ok, response) => {
            // helper 返回 "OK raised" 说明窗口确实被 SHELLDLL_DefView 压过，本次重新置顶了
            if (ok && response && response.indexOf("OK raised") >= 0) {
                const now = Date.now();
                if (now - this.zOrderRaisedAt > 10000) {
                    this.zOrderRaisedAt = now;
                    this.debugLog("z-order restored (was under DefView)");
                }
            }
        }).then((ok) => {
            this.zOrderChecking = false;
            if (ok) {
                return;
            }
            const now = Date.now();
            if (now - this.zOrderFailAt > 5000) {
                this.zOrderFailAt = now;
                this.debugLog("z-order check failed");
            }
        }, () => {
            this.zOrderChecking = false;
        });
    }

    /** helper 掉线后每 10 秒重试一次启动，避免每秒复制 exe / spawn 的开销 */
    tryRestartHelper() {
        const now = Date.now();
        if (now - this.helperRetryAt < 10000) {
            return;
        }
        this.helperRetryAt = now;
        this.startHelper();
    }

    /** helper 不可用时的兜底：每 5 秒最多调一次 PowerShell 置顶（无自检，成本较高） */
    checkRaiseViaPowerShell(hwnd) {
        const now = Date.now();
        if (now - this.zOrderPsAt < 5000) {
            return;
        }
        this.zOrderPsAt = now;
        try {
            const scriptPath = path.join(window.siyuan.config.system.workspaceDir, "data", "plugins", PLUGIN_NAME, "desktop-layer.ps1");
            const {execFile} = require("child_process");
            execFile("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath, "-Hwnd", hwnd, "-Raise"],
                {windowsHide: true}, () => {
                    // 兜底失败不影响主功能
                });
        } catch (e) {
            // 忽略
        }
    }

    /** 多次延迟触发，覆盖 shell 异步重排的时间窗（minimize 后重排可能滞后几百毫秒） */
    scheduleRaise() {
        if (!this.config.desktopLayer) {
            return;
        }
        // 事件密集时限制待执行数量，避免定时器堆积
        if (this.raiseTimers.size > 12) {
            return;
        }
        for (const delay of Z_ORDER_RAISE_DELAYS) {
            const timer = setTimeout(() => {
                this.raiseTimers.delete(timer);
                this.checkRaise();
            }, delay);
            this.raiseTimers.add(timer);
        }
    }

    /**
     * 监听思源自身窗口的显示状态变化：最小化/恢复/隐藏/显示/新窗口都会让 shell
     * 重排桌面层 z-order，触发一次延迟置顶。
     */
    watchSiyuanWindows() {
        const {BrowserWindow, app} = this.electronMain;
        const bind = (win) => {
            if (!win || win === this.win || win.isDestroyed()) {
                return;
            }
            if (this.siyuanWindowBindings.some((item) => item.win === win)) {
                return;
            }
            const onMinimize = () => this.scheduleRaise();
            const onRestore = () => this.scheduleRaise();
            const onShow = () => this.scheduleRaise();
            const onHide = () => this.scheduleRaise();
            win.on("minimize", onMinimize);
            win.on("restore", onRestore);
            win.on("show", onShow);
            win.on("hide", onHide);
            this.siyuanWindowBindings.push({win, onMinimize, onRestore, onShow, onHide});
        };
        BrowserWindow.getAllWindows().forEach((win) => bind(win));
        this.siyuanWindowCreatedHandler = (_event, win) => bind(win);
        app.on("browser-window-created", this.siyuanWindowCreatedHandler);
    }

    unwatchSiyuanWindows() {
        const {app} = this.electronMain || {};
        if (app && this.siyuanWindowCreatedHandler) {
            app.removeListener("browser-window-created", this.siyuanWindowCreatedHandler);
            this.siyuanWindowCreatedHandler = null;
        }
        if (!this.siyuanWindowBindings) {
            return;
        }
        for (const item of this.siyuanWindowBindings) {
            try {
                const win = item.win;
                if (!win || win.isDestroyed()) {
                    continue;
                }
                win.removeListener("minimize", item.onMinimize);
                win.removeListener("restore", item.onRestore);
                win.removeListener("show", item.onShow);
                win.removeListener("hide", item.onHide);
            } catch (e) {
                // 忽略
            }
        }
        this.siyuanWindowBindings = [];
    }

    registerIpc() {
        const ipcMain = this.electronMain.ipcMain;
        // 子窗口 → 主进程用单向 send，主进程执行完后用 webContents.send 把结果推送回子窗口。
        // 不用 ipcRenderer.invoke：窗口在桌面层与顶层之间重挂父窗口后，invoke 的响应会丢失
        // （主进程 handler 已执行、渲染进程的 .then 永远收不到），导致"添加任务/手动刷新后列表不更新"。
        const push = (state) => {
            if (!state || !this.win || this.win.isDestroyed()) {
                return;
            }
            try {
                this.win.webContents.send(CH + ":update", state);
            } catch (e) {
                // 窗口销毁竞态，忽略
            }
        };
        const on = (name, fn) => {
            const channel = CH + ":" + name;
            ipcMain.removeAllListeners(channel);
            ipcMain.on(channel, (_event, payload) => {
                Promise.resolve()
                    .then(() => fn(payload))
                    .then((state) => push(state))
                    .catch((e) => this.debugLog("cmd " + name + " error " + String((e && e.message) || e)));
            });
        };
        on("query", () => this.getState());
        on("refresh", () => this.getState());
        on("log", (text) => {
            this.debugLog(String(text || ""));
            return null;
        });
        on("fields:init", () => this.initFieldsAndState());
        on("task:update", (payload) => this.updateTask(payload));
        on("task:create", (payload) => this.createTask(payload));
        on("task:delete", (payload) => this.deleteTask(payload));
        on("toggle", (payload) => this.toggleTask(payload));
        on("add", (payload) => this.addTask(payload));
        on("config:set", (payload) => this.setConfig(payload));
        on("drag:start", () => null);
        on("drag:move", (payload) => {
            if (!this.win || this.win.isDestroyed() || !this.targetSize) {
                return null;
            }
            // 桌面层子窗口坐标系不同，须等提权到顶层后再跟随鼠标
            if (this.config.desktopLayer && !this.inputTopLevel) {
                return null;
            }
            const dx = Number(payload && payload.dx) || 0;
            const dy = Number(payload && payload.dy) || 0;
            // 每帧同时锁定目标尺寸：跨屏（不同 DPI）拖动时 Windows 会重算窗口尺寸，
            // 只改位置会让拖动中窗口变大，这里用固定宽高覆盖
            const bounds = this.win.getBounds();
            this.win.setBounds({
                x: Math.round(bounds.x + dx),
                y: Math.round(bounds.y + dy),
                width: this.targetSize.width,
                height: this.targetSize.height,
            });
            return null;
        });
        on("drag:end", () => {
            this.enforceSize();
            this.saveBounds();
            return null;
        });
        on("input:mode", (editing) => Promise.resolve(this.setTopLevelMode(Boolean(editing))).then(() => null));
        on("open-external", (url) => {
            try {
                require("electron").shell.openExternal(String(url));
            } catch (e) {
                // 忽略打开失败
            }
            return null;
        });
        ipcMain.removeAllListeners(CH + ":hide");
        ipcMain.on(CH + ":hide", () => {
            if (this.win && !this.win.isDestroyed()) {
                this.win.hide();
            }
        });
    }

    unregisterIpc() {
        try {
            const ipcMain = this.electronMain.ipcMain;
            ["query", "refresh", "log", "fields:init", "task:update", "task:create", "task:delete", "drag:start", "drag:move", "drag:end", "toggle", "add", "config:set", "input:mode", "open-external"].forEach((name) => {
                ipcMain.removeAllListeners(CH + ":" + name);
            });
            ipcMain.removeAllListeners(CH + ":hide");
        } catch (e) {
            // 忽略
        }
    }

    /**
     * 直接走 HTTP 调用内核 API（带 token）。
     * fetchSyncPost 经过思源前端通道，读取属性视图时可能返回旧快照；
     * 直连 HTTP 能读到最新数据。
     */
    async apiPost(path, payload) {
        const origin = window.location && window.location.origin;
        const base = origin && origin.indexOf("http") === 0 ? origin : "http://127.0.0.1:6806";
        const token = (window.siyuan && window.siyuan.config && window.siyuan.config.api && window.siyuan.config.api.token) || "";
        const response = await fetch(base + path, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Authorization": "Token " + token,
            },
            body: JSON.stringify(payload),
        });
        return response.json();
    }

    /** 由数据库块 ID 解析 avID */
    async resolveAv() {
        const blockId = String(this.config.blockId || "").replace(/[^0-9A-Za-z-]/g, "");
        if (!blockId) {
            return null;
        }
        // 同一数据库块缓存 avID：避免每次轮询/操作都重新 SQL + DOM 解析
        if (this.avCache && this.avCache.blockId === blockId) {
            return {avID: this.avCache.avID, blockID: blockId};
        }
        const res = await fetchSyncPost("/api/query/sql", {
            stmt: "SELECT id, type, box, path FROM blocks WHERE id = '" + blockId + "' LIMIT 1",
            mode: "readonly",
        });
        if (res.code !== 0) {
            throw new Error(res.msg || "查询数据库块失败");
        }
        const row = Array.isArray(res.data) ? res.data[0] : null;
        if (!row) {
            throw new Error("找不到数据库块，请检查配置的块 ID");
        }
        if (row.type !== "av") {
            throw new Error("该块不是数据库块（type=" + row.type + "），请复制数据库块的 ID");
        }

        // 方式一：块 DOM 上的 data-av-id（最快）
        try {
            const domRes = await fetchSyncPost("/api/block/getBlockDOM", {id: blockId});
            if (domRes && domRes.code === 0 && domRes.data && domRes.data.dom) {
                const match = String(domRes.data.dom).match(/data-av-id="([^"]+)"/);
                if (match) {
                    this.avCache = {blockId, avID: match[1]};
                    return {avID: match[1], blockID: blockId};
                }
            }
        } catch (e) {
            // 继续尝试文件解析
        }

        // 方式二：读文档 .sy 文件，从 NodeAttributeView 节点取 AttributeViewID
        if (row.box && row.path) {
            try {
                const syPath = path.join(window.siyuan.config.system.workspaceDir, "data",
                    String(row.box), String(row.path));
                const doc = JSON.parse(fs.readFileSync(syPath, "utf8"));
                const avID = findAttributeViewID(doc, blockId);
                if (avID) {
                    this.avCache = {blockId, avID};
                    return {avID, blockID: blockId};
                }
            } catch (e) {
                // 继续到报错
            }
        }
        throw new Error("无法解析数据库 ID，请确认填的是数据库块 ID（不是文档 ID）");
    }

    async fetchAvRows() {
        const ids = await this.resolveAv();
        if (!ids) {
            return null;
        }
        // 读原始数据（getAttributeView），不经过视图渲染：
        // 视图可能配置了「隐藏空分组」，状态为空的刚创建任务会被隐藏导致读不到
        const data = await this.readAttributeView(ids);
        return {ids, data};
    }

    /** 从原始 av 数据解析任务（不依赖视图渲染，避免空分组被隐藏） */
    parseTasks(data) {
        const av = data && data.av;
        if (!av) {
            return [];
        }
        const keyValues = av.keyValues || [];
        const primary = keyValues.find((kv) => kv.key && kv.key.type === "block");
        if (!primary) {
            return [];
        }
        const findKV = (name) => keyValues.find((kv) => kv.key && kv.key.name === name);
        const statusKV = findKV(STATUS_KEY_NAME);
        const contentKV = findKV("内容");
        const dueKV = findKV("截止日期");
        const priorityKV = findKV("优先级");
        const valueOf = (kv, blockID) => {
            if (!kv) {
                return null;
            }
            for (const value of kv.values || []) {
                if (value.blockID === blockID) {
                    return value;
                }
            }
            return null;
        };
        const tasks = [];
        const seen = new Set();
        for (const value of primary.values || []) {
            const blockID = value.blockID || value.id;
            if (!blockID || seen.has(blockID)) {
                continue;
            }
            const text = value.block && value.block.content ? String(value.block.content) : "";
            if (!text) {
                continue;
            }
            seen.add(blockID);
            const status = statusText(valueOf(statusKV, blockID)) || STATUS_TODO;
            if (status === STATUS_DONE || status === STATUS_CANCELLED) {
                continue;
            }
            tasks.push({
                id: blockID,
                text,
                status,
                content: textValue(valueOf(contentKV, blockID)),
                dueDate: dateValue(valueOf(dueKV, blockID)),
                priority: statusText(valueOf(priorityKV, blockID)),
            });
        }
        // 按任务 ID（时间戳）降序：新任务在前，与数据库视图一致
        tasks.sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
        return tasks;
    }

    async getState() {
        const config = this.config;
        const theme = resolveTheme(config.theme);
        if (!config.blockId) {
            return {mode: "demo", tasks: this.demoTasks.map((task) => ({...task})), config, theme};
        }
        try {
            if (!this.fieldsInitialized) {
                // 首次连接：补建/排序字段并设置看板分组（失败不阻塞读取）
                try {
                    await this.initializeFields(false);
                } catch (e) {
                    // 忽略初始化失败，继续读取
                }
            }
            const result = await this.fetchAvRows();
            const tasks = this.parseTasks(result && result.data);
            this.debugLog("state live tasks=" + tasks.length);
            return {mode: "live", tasks, config, theme};
        } catch (e) {
            // 数据库块可能被删除重建：清掉 avID 缓存，下轮重新解析
            this.avCache = null;
            return {mode: "error", tasks: [], config, theme, error: String(e && e.message || e)};
        }
    }

    /**
     * 初始化数据库字段（幂等，可重复执行）：
     * 1. 按 REQUIRED_FIELDS 顺序补建缺失字段
     * 2. 校正全局字段顺序（sortAttributeViewKey）
     * 3. 校正当前视图列顺序（sortAttributeViewViewKey）
     * 4. 把当前视图分组设为「状态」（看板按状态分列）
     */
    async initializeFields(force) {
        if (this.fieldsInitialized && !force) {
            return;
        }
        try {
            await this.doInitializeFields(force);
        } finally {
            // 无论成功失败都只自动执行一次，避免轮询反复重试导致界面反复刷新
            this.fieldsInitialized = true;
        }
    }

    async doInitializeFields(force) {
        const ids = await this.resolveAv();
        if (!ids) {
            return;
        }
        let data = await this.readAttributeView(ids);
        let keys = ((data && data.av && data.av.keyValues) || [])
            .map((item) => item.key).filter(Boolean);
        let primary = keys.find((key) => key.type === "block");
        if (!primary) {
            throw new Error("数据库缺少主键字段");
        }

        // 0. 只保留任务字段：删除其他列（思源自带的「单选」/用户自建列）
        const keepNames = ["状态", "优先级", "截止日期", "内容", "创建时间", "更新时间"];
        const extraColumns = keys.filter((key) => key.type !== "block" && keepNames.indexOf(key.name) < 0);
        for (const column of extraColumns) {
            try {
                await fetchSyncPost("/api/av/removeAttributeViewKey", {
                    avID: ids.avID,
                    keyID: column.id,
                    removeRelationDest: false,
                });
                keys = keys.filter((key) => key.id !== column.id);
                this.debugLog("removed column: " + column.name);
            } catch (e) {
                // 删除失败忽略，不影响后续初始化
            }
        }

        // 1. 补建缺失字段
        let created = false;
        for (const field of REQUIRED_FIELDS) {
            if (keys.some((key) => key.name === field.name)) {
                continue;
            }
            const keyID = newNodeID();
            const addRes = await fetchSyncPost("/api/av/addAttributeViewKey", {
                avID: ids.avID,
                keyID,
                keyName: field.name,
                keyType: field.type,
                keyIcon: "",
                previousKeyID: primary.id,
            });
            if (addRes.code !== 0) {
                throw new Error("自动创建「" + field.name + "」字段失败：" + (addRes.msg || "请在思源中手动添加"));
            }
            created = true;
        }

        // 重读，确保拿到真实字段 ID
        if (created) {
            data = await this.readAttributeView(ids);
            keys = ((data && data.av && data.av.keyValues) || [])
                .map((item) => item.key).filter(Boolean);
            primary = keys.find((key) => key.type === "block");
        }
        this.fieldIds = {};
        if (primary) {
            this.fieldIds["主键"] = primary.id;
        }
        for (const field of REQUIRED_FIELDS) {
            const existing = keys.find((key) => key.name === field.name);
            if (existing) {
                this.fieldIds[field.name] = existing.id;
            }
        }

        // 快速路径：字段齐全、顺序正确且非强制时跳过重排
        const targetOrder = [];
        if (primary) {
            targetOrder.push(primary.id);
        }
        for (const field of REQUIRED_FIELDS) {
            if (this.fieldIds[field.name]) {
                targetOrder.push(this.fieldIds[field.name]);
            }
        }
        const currentOrder = keys.map((key) => key.id).filter((id) => targetOrder.includes(id));
        const orderOk = targetOrder.length === currentOrder.length &&
            targetOrder.every((id, index) => currentOrder[index] === id);
        if (orderOk && !created && !force) {
            return;
        }

        // 2. 全局字段顺序：主键 → 状态 → 优先级 → 截止日期 → 内容 → 创建时间 → 更新时间
        let prev = primary;
        for (const field of REQUIRED_FIELDS) {
            const existing = keys.find((key) => key.name === field.name);
            if (!existing || !prev) {
                continue;
            }
            await fetchSyncPost("/api/av/sortAttributeViewKey", {
                avID: ids.avID,
                keyID: existing.id,
                previousKeyID: prev.id,
            });
            prev = existing;
        }

        // 3. 当前视图列顺序 + 4. 看板分组（失败不影响字段补建）
        try {
            const renderRes = await fetchSyncPost("/api/av/renderAttributeView", {
                id: ids.avID,
                blockID: ids.blockID,
                pageSize: 1,
            });
            const viewID = renderRes.data && renderRes.data.viewID;
            if (viewID) {
                let vprev = primary;
                for (const field of REQUIRED_FIELDS) {
                    const existing = keys.find((key) => key.name === field.name);
                    if (!existing || !vprev) {
                        continue;
                    }
                    await fetchSyncPost("/api/av/sortAttributeViewViewKey", {
                        avID: ids.avID,
                        viewID,
                        keyID: existing.id,
                        previousKeyID: vprev.id,
                    });
                    vprev = existing;
                }
            }
            const statusKeyID = this.fieldIds[STATUS_KEY_NAME];
            if (statusKeyID) {
                await fetchSyncPost("/api/av/setAttrViewGroup", {
                    avID: ids.avID,
                    blockID: ids.blockID,
                    group: {
                        field: statusKeyID,
                        method: 0,
                        order: 3,
                        hideEmpty: false,
                    },
                });
            }
        } catch (e) {
            // 视图排版失败不影响字段补建
        }

        // 5. 校正状态/优先级选项颜色（思源无公开接口，走内部事务 updateAttrViewColOption）
        try {
            await this.fixOptionColors(ids);
        } catch (e) {
            // 颜色校正失败不影响功能
        }
    }

    /** 标准化「状态」「优先级」选项（含颜色）：状态五种、优先级三种 */
    async fixOptionColors(ids) {
        let data;
        try {
            data = await this.readAttributeView(ids);
        } catch (e) {
            return;
        }
        const keys = ((data && data.av && data.av.keyValues) || [])
            .map((item) => item.key).filter(Boolean);
        const operations = [];

        const statusKey = keys.find((item) => item.name === STATUS_KEY_NAME);
        if (statusKey) {
            operations.push({
                action: "updateAttrViewColOptions",
                id: statusKey.id,
                avID: ids.avID,
                data: [
                    {name: "待处理", color: "3", desc: ""},
                    {name: "延迟", color: "2", desc: ""},
                    {name: "已完成", color: "4", desc: ""},
                    {name: "已取消", color: "5", desc: ""},
                ],
            });
        }

        const priorityKey = keys.find((item) => item.name === "优先级");
        if (priorityKey) {
            operations.push({
                action: "updateAttrViewColOptions",
                id: priorityKey.id,
                avID: ids.avID,
                data: [
                    {name: "高", color: "1", desc: ""},
                    {name: "中", color: "2", desc: ""},
                    {name: "低", color: "5", desc: ""},
                ],
            });
        }

        if (!operations.length) {
            return;
        }
        const txRes = await fetchSyncPost("/api/transactions", {
            reqId: Date.now(),
            session: PLUGIN_NAME,
            app: PLUGIN_NAME,
            transactions: [{doOperations: operations, undoOperations: []}],
        });
        if (txRes.code !== 0) {
            throw new Error(txRes.msg || "修正选项失败");
        }
        this.debugLog("fixed options: " + operations.length);
    }

    async initFieldsAndState() {
        try {
            this.fieldsInitialized = false;
            await this.initializeFields(true);
            return this.getState();
        } catch (e) {
            return this.errorState(e && e.message || e);
        }
    }

    /** 详情面板保存：更新标题/内容/截止日期/状态/优先级 */
    async updateTask(payload) {
        const id = String(payload && payload.id || "");
        if (!id || !this.config.blockId) {
            return this.getState();
        }
        // 乐观临时行尚未落库：忽略，避免 item not found
        if (id.indexOf("temp-") === 0) {
            return this.getState();
        }
        try {
            const ids = await this.resolveAv();
            if (!ids) {
                return this.getState();
            }
            if (!this.fieldIds["主键"]) {
                await this.initializeFields(true);
            }
            const fields = this.fieldIds;
            if (payload.title !== undefined) {
                const title = String(payload.title || "").trim();
                if (title) {
                    await this.setCell(ids, fields["主键"], id, {type: "block", block: {content: title}});
                }
            }
            if (payload.content !== undefined) {
                await this.setCell(ids, fields["内容"], id, {type: "text", text: {content: String(payload.content || "")}});
            }
            if (payload.dueDate !== undefined) {
                const ts = Number(payload.dueDate) || 0;
                await this.setCell(ids, fields["截止日期"], id, ts > 0
                    ? {type: "date", date: {content: ts, isNotEmpty: true}}
                    : {type: "date", date: {content: 0, isNotEmpty: false}});
            }
            if (payload.status) {
                await this.setCell(ids, fields[STATUS_KEY_NAME], id, {
                    type: "select",
                    mSelect: [{content: payload.status, color: STATUS_COLORS[payload.status] || "1"}],
                });
            }
            if (payload.priority) {
                await this.setCell(ids, fields["优先级"], id, {
                    type: "select",
                    mSelect: [{content: payload.priority, color: PRIORITY_COLORS[payload.priority] || "1"}],
                });
            }
            return this.getState();
        } catch (e) {
            return this.errorState(e && e.message || e);
        }
    }

    /** 统一的错误状态：返回带 error 的当前 state */
    async errorState(message) {
        const state = await this.getState();
        return {...state, error: String(message || "未知错误")};
    }

    /** 读属性视图原始数据（直连 HTTP 拿最新，失败回退前端通道） */
    async readAttributeView(ids) {
        const request = {id: ids.avID, blockID: ids.blockID};
        let res;
        try {
            res = await this.apiPost("/api/av/getAttributeView", request);
        } catch (e) {
            res = await fetchSyncPost("/api/av/getAttributeView", request);
        }
        if (!res || res.code !== 0) {
            throw new Error((res && res.msg) || "读取数据库失败");
        }
        return res.data || {};
    }

    /** 写单个单元格（keyID 为空时跳过） */
    async setCell(ids, keyID, itemID, value) {
        if (!keyID) {
            return;
        }
        const res = await fetchSyncPost("/api/av/setAttributeViewBlockAttr", {
            avID: ids.avID,
            keyID,
            itemID,
            value,
        });
        if (res.code !== 0) {
            throw new Error(res.msg || "更新失败");
        }
    }

    /** 轮询等待指定标题的新行出现，返回包含它的 state */
    async waitForTaskByTitle(title, attempts) {
        const max = Math.max(1, Number(attempts) || 6);
        for (let i = 0; i < max; i++) {
            const state = await this.getState();
            if (state.mode === "live" && state.tasks.some((task) => task.text === title)) {
                return state;
            }
            await new Promise((resolve) => setTimeout(resolve, 250));
        }
        return this.getState();
    }

    /** 按标题找最新一行（parseTasks 已按 ID 降序，取第一个匹配） */
    async findFreshRowByTitle(title) {
        const result = await this.fetchAvRows();
        const tasks = this.parseTasks(result && result.data);
        const matches = tasks.filter((task) => task.text === title);
        return matches.length ? matches[0] : null;
    }

    debugLog(text) {
        try {
            const logPath = path.join(window.siyuan.config.system.workspaceDir, "data", "plugins", PLUGIN_NAME, "debug.log");
            // 日志超过 512KB 时清空，避免无限增长
            try {
                if (fs.statSync(logPath).size > 512 * 1024) {
                    fs.writeFileSync(logPath, "");
                }
            } catch (e) {
                // 文件不存在，首次写入
            }
            fs.appendFileSync(logPath, new Date().toISOString() + " " + text + "\n");
        } catch (e) {
            // 忽略
        }
    }

    /** 详情面板新建：添加行并写入内容/日期/优先级，默认状态待处理 */
    async createTask(payload) {
        const title = String(payload && payload.title || "").trim();
        if (!title) {
            return this.getState();
        }
        if (!this.config.blockId) {
            this.demoTasks.unshift({id: "demo-" + Date.now(), text: title, status: STATUS_TODO});
            return this.getState();
        }
        try {
            const ids = await this.resolveAv();
            if (!ids) {
                return this.getState();
            }
            this.debugLog("create start title=" + title);
            const res = await fetchSyncPost("/api/av/addAttributeViewBlocks", {
                avID: ids.avID,
                blockID: ids.blockID,
                viewID: "",
                groupID: "",
                previousID: "",
                srcs: [{isDetached: true, content: title}],
            });
            this.debugLog("create add code=" + res.code + " msg=" + (res.msg || ""));
            if (res.code !== 0) {
                return this.errorState(res.msg || "添加任务失败");
            }
            // 立即补齐字段（状态/内容/日期/优先级），让数据库中的数据完整
            try {
                await this.applyNewRowFields(ids, title, payload);
            } catch (e) {
                // 补字段失败不影响添加结果
            }
            // 等待新行可读，确保返回的列表包含它（避免界面要等 30 秒轮询才出现）
            return this.waitForTaskByTitle(title, 6);
        } catch (e) {
            this.debugLog("create error " + String(e && e.message || e));
            return {...(await this.getState()), error: String(e && e.message || e)};
        }
    }

    async deleteTask(payload) {
        const id = String(payload && payload.id || "");
        if (!id) {
            return this.getState();
        }
        // 乐观临时行尚未落库：忽略
        if (id.indexOf("temp-") === 0) {
            return this.getState();
        }
        if (!this.config.blockId) {
            this.demoTasks = this.demoTasks.filter((task) => task.id !== id);
            return this.getState();
        }
        try {
            const ids = await this.resolveAv();
            if (!ids) {
                return this.getState();
            }
            const res = await fetchSyncPost("/api/av/removeAttributeViewBlocks", {
                avID: ids.avID,
                srcIDs: [id],
            });
            if (res.code !== 0) {
                return this.errorState(res.msg || "删除失败");
            }
            return this.getState();
        } catch (e) {
            return this.errorState(e && e.message || e);
        }
    }

    /** 给新建行补齐字段（默认状态「待处理」，其余字段按 payload 写入） */
    async applyNewRowFields(ids, title, payload) {
        if (!this.fieldIds[STATUS_KEY_NAME]) {
            await this.initializeFields(true);
        }
        const fresh = await this.findFreshRowByTitle(title);
        if (!fresh) {
            return;
        }
        const fields = this.fieldIds;
        const statusValue = (payload && payload.status) || STATUS_TODO;
        await this.setCell(ids, fields[STATUS_KEY_NAME], fresh.id, {
            type: "select",
            mSelect: [{content: statusValue, color: STATUS_COLORS[statusValue] || "1"}],
        });
        if (payload && payload.content) {
            await this.setCell(ids, fields["内容"], fresh.id, {type: "text", text: {content: String(payload.content)}});
        }
        if (payload && payload.dueDate) {
            const ts = Number(payload.dueDate) || 0;
            if (ts > 0) {
                await this.setCell(ids, fields["截止日期"], fresh.id, {type: "date", date: {content: ts, isNotEmpty: true}});
            }
        }
        if (payload && payload.priority) {
            await this.setCell(ids, fields["优先级"], fresh.id, {
                type: "select",
                mSelect: [{content: payload.priority, color: PRIORITY_COLORS[payload.priority] || "1"}],
            });
        }
    }

    /** 只读获取指定字段的 ID（避免为拿 ID 触发完整初始化） */
    async fetchFieldId(ids, name) {
        let data;
        try {
            data = await this.readAttributeView(ids);
        } catch (e) {
            return null;
        }
        const keys = ((data && data.av && data.av.keyValues) || [])
            .map((item) => item.key).filter(Boolean);
        const key = keys.find((item) => item.name === name);
        return key ? key.id : null;
    }

    async toggleTask(payload) {
        const id = String(payload && payload.id || "");
        if (!id) {
            return this.getState();
        }
        // 乐观临时行尚未落库：忽略，等真实行出现
        if (id.indexOf("temp-") === 0) {
            return this.getState();
        }
        if (!this.config.blockId) {
            this.demoTasks = this.demoTasks.filter((task) => task.id !== id);
            return this.getState();
        }
        try {
            const ids = await this.resolveAv();
            if (!ids) {
                return this.getState();
            }
            let statusKeyID = this.fieldIds[STATUS_KEY_NAME];
            if (!statusKeyID) {
                statusKeyID = await this.fetchFieldId(ids, STATUS_KEY_NAME);
                if (statusKeyID) {
                    this.fieldIds[STATUS_KEY_NAME] = statusKeyID;
                }
            }
            if (!statusKeyID) {
                throw new Error("数据库缺少「状态」字段");
            }
            this.debugLog("toggle id=" + id + " key=" + statusKeyID);
            await this.setCell(ids, statusKeyID, id, {
                type: "select",
                mSelect: [{content: STATUS_DONE, color: "4"}],
            });
            return this.getState();
        } catch (e) {
            return this.errorState(e && e.message || e);
        }
    }

    async addTask(payload) {
        const text = String(payload && payload.text || "").trim();
        if (!text) {
            return this.getState();
        }
        if (!this.config.blockId) {
            this.demoTasks.unshift({id: "demo-" + Date.now(), text, status: STATUS_TODO});
            return this.getState();
        }
        try {
            const ids = await this.resolveAv();
            if (!ids) {
                return this.getState();
            }
            const res = await fetchSyncPost("/api/av/addAttributeViewBlocks", {
                avID: ids.avID,
                blockID: ids.blockID,
                viewID: "",
                groupID: "",
                previousID: "",
                srcs: [{isDetached: true, content: text}],
            });
            if (res.code !== 0) {
                return this.errorState(res.msg || "添加任务失败");
            }
            // 立即补默认字段（状态「待处理」等），让数据库中的数据完整
            try {
                await this.applyNewRowFields(ids, text, {});
            } catch (e) {
                // 补字段失败不影响添加结果
            }
            // 等待新行可读，返回真实行数据（避免临时行导致点击完成失败）
            return this.waitForTaskByTitle(text, 8);
        } catch (e) {
            return this.errorState(e && e.message || e);
        }
    }

    setConfig(payload) {
        const blockId = String(payload && payload.blockId || "").trim();
        let theme = String(payload && payload.theme || "auto");
        if (["auto", "dark", "light"].indexOf(theme) < 0) {
            theme = "auto";
        }
        const changedBlock = blockId !== this.config.blockId;
        // 轮询固定 30 秒；固定在桌面层是默认行为，均不再提供设置项
        this.config = {
            ...this.config,
            blockId,
            interval: DEFAULT_CONFIG.interval,
            theme,
            alwaysOnTop: false,
            desktopLayer: true,
        };
        if (changedBlock) {
            // 换了数据库块：清空 avID 缓存与字段 ID，下次读取时重新初始化
            this.avCache = null;
            this.fieldsInitialized = false;
            this.fieldIds = {};
        }
        saveConfig(this.config);
        this.startPolling();
        return this.getState();
    }

    startPolling() {
        this.stopPolling();
        // 轮询固定 30 秒
        const seconds = DEFAULT_CONFIG.interval;
        this.pollTimer = setInterval(() => {
            this.pushState();
        }, seconds * 1000);
    }

    stopPolling() {
        if (this.pollTimer) {
            clearInterval(this.pollTimer);
            this.pollTimer = null;
        }
    }

    async pushState() {
        if (!this.win || this.win.isDestroyed()) {
            return;
        }
        // 定时兜底校正尺寸
        this.enforceSize();
        const state = await this.getState();
        if (this.win && !this.win.isDestroyed()) {
            this.win.webContents.send(CH + ":update", state);
        }
    }
}

module.exports = TodoWidgetPlugin;
