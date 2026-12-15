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

// 顶栏图标：独立 SVG 文件（topbar-icon.svg），代码不内联图形
let topBarIconMarkup = "";
let topBarIconError = "";
function loadTopBarIconMarkup() {
    if (topBarIconMarkup) {
        return topBarIconMarkup;
    }
    // 候选路径：插件模块目录（__dirname）→ 思源工作空间插件目录
    const candidates = [];
    if (typeof __dirname === "string" && __dirname) {
        candidates.push(path.join(__dirname, "topbar-icon.svg"));
    }
    try {
        const workspaceDir = window.siyuan && window.siyuan.config && window.siyuan.config.system &&
            window.siyuan.config.system.workspaceDir;
        if (workspaceDir) {
            candidates.push(path.join(workspaceDir, "data", "plugins", PLUGIN_NAME, "topbar-icon.svg"));
        }
    } catch (e) {
        // 忽略
    }
    for (const file of candidates) {
        try {
            const svgText = fs.readFileSync(file, "utf8");
            const match = svgText.match(/<svg[^>]*>([\s\S]*?)<\/svg>/i);
            topBarIconMarkup = (match ? match[1] : svgText).trim();
            return topBarIconMarkup;
        } catch (e) {
            topBarIconError = file + " -> " + (e && e.message || e);
        }
    }
    topBarIconError = topBarIconError || "no candidate path";
    return "";
}

const DEFAULT_CONFIG = {
    blockId: "",
    // 轮询固定 30 秒（不再提供配置项）
    interval: 30,
    // 主题：auto=跟随思源，dark=暗色，light=亮色
    theme: "auto",
    alwaysOnTop: false,
    desktopLayer: true,
};

// 诊断快照：默认 3 秒采样一次，只在关键状态变化时落盘（避免拖动窗口时刷屏）
const DIAG_INTERVAL = 3000;
// 桌面状态快速轮询窗口（兜底）：触发式查询命中时无需等待；
// 只有查询撞上切换动画中间态（误判）时，由 60ms 轮询在窗口内快速纠正。
// 新操作只重置窗口起点（延续、不累加），窗口结束自动停止。
const STATE_POLL_FAST_INTERVAL = 60;
const STATE_POLL_WINDOW_MS = 4000;
// 窗口结束后若仍处于「显示桌面」（组件 topmost），保留慢速兜底：
// 点击任务栏「显示桌面」按钮恢复时前台不变、无任何 WinEvent，只能靠它检测退出。
const STATE_POLL_SLOW_EVERY = 4;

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
        if (appearance) {
            // 思源 appearance.mode：0 = light，1 = dark（重启早期 data-theme-mode
            // 属性尚未就绪时靠它兜底，不能把 1 当成 light）
            if (Number(appearance.mode) === 1) {
                return "dark";
            }
            if (Number(appearance.mode) === 0) {
                return "light";
            }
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
// 写入前只接受合法选项值：避免脏数据（如含替换字符的旧值）继续写入数据库
const VALID_PRIORITIES = ["高", "中", "低"];
const VALID_STATUSES = [STATUS_TODO, STATUS_DONE];
function pickPriority(value) {
    return VALID_PRIORITIES.indexOf(value) >= 0 ? value : "低";
}
function pickStatus(value) {
    return VALID_STATUSES.indexOf(value) >= 0 ? value : STATUS_TODO;
}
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
        this.fieldsInitialized = false;
        this.fieldsInitializing = false;
        this.fieldIds = {};
        this.lastBounds = null;
        this.resizeSaveTimer = null;
        this.moveSaveTimer = null;
        this.targetSize = null;
        this.avCache = null;
        this.helper = null;
        this.helperQueue = null;
        this.siyuanWindowBindings = [];
        this.siyuanWindowCreatedHandler = null;
        this.diagTimer = null;
        this.diagChecking = false;
        this.lastDiag = null;
        this.diagHotkey = "Control+Alt+D";
        this.userHidden = false;
        this.desktopTopmost = false;
        this.statePollTimer = null;
        this.statePollingUntil = 0;
        this.statePollCount = 0;
        this.reorderPendingTimer = null;
        this.reorderWaitTimer = null;
        this.windAnimUntil = 0;
        this.topBarElement = null;
        this.topBarTimer = null;
        this.topBarObserver = null;
        this.topBarAddedAt = 0;

        this.remote = require("@electron/remote");
        this.electronMain = this.remote.require("electron");

        this.registerIpc();
        this.startHelper();
        this.createWindow();
        this.watchSiyuanWindows();
        this.logEnv();
        this.startDiagWatch();
        this.registerDiagHotkey();
        this.startDesktopKeeper();
        this.createTopBar();
        this.startTopBarWatch();
        this.startPolling();
    }

    onunload() {
        this.stopPolling();
        this.stopDiagWatch();
        this.stopDesktopKeeper();
        this.stopTopBarWatch();
        this.unregisterDiagHotkey();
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
            button = document.querySelector('[aria-label="桌面待办"]');
        }
        if (!button) {
            return;
        }
        // 顶栏图标来自独立文件 topbar-icon.svg（16×16），代码不内联图形
        const iconMarkup = loadTopBarIconMarkup();
        if (!iconMarkup) {
            this.debugLog("topbar icon svg missing: " + topBarIconError);
            return;
        }
        try {
            const svg = button.querySelector("svg");
            if (svg) {
                // 直接替换原 SVG 的图形：按钮尺寸/布局完全沿用思源原样。
                // 不要用「叠加自定义 SVG + 原图标 opacity:0」——重启后顶栏渲染时序下会不可见。
                if (svg.getAttribute("data-todowidget") !== "1") {
                    svg.setAttribute("viewBox", "0 1.5 16 12");
                    svg.setAttribute("data-todowidget", "1");
                    svg.innerHTML = iconMarkup;
                }
            } else if (!button.querySelector(".todowidget-topbar-icon")) {
                // 罕见：按钮内没有 svg（不同思源版本），退回到绝对定位叠加
                if (getComputedStyle(button).position === "static") {
                    button.style.position = "relative";
                }
                const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
                icon.setAttribute("viewBox", "0 1.5 16 12");
                icon.setAttribute("class", "todowidget-topbar-icon");
                icon.style.cssText =
                    "position:absolute;left:50%;top:50%;width:16px;height:16px;" +
                    "transform:translate(-50%,-50%);pointer-events:none;";
                icon.innerHTML = iconMarkup;
                button.appendChild(icon);
            }
            // 诊断：记录按钮真实状态（是否已替换 / svg 数量 / aria-label）
            this.debugLog("topbar diag: tag=" + (button.tagName || "?") +
                " replaced=" + (svg && svg.getAttribute("data-todowidget") === "1" ? 1 : 0) +
                " svgCount=" + button.querySelectorAll("svg").length +
                " label=" + (button.getAttribute ? (button.getAttribute("aria-label") || "") : "?"));
        } catch (e) {
            this.debugLog("topbar icon error " + String((e && e.message) || e));
        }
    }

    /** 创建顶栏按钮（思源重渲染顶栏后按钮可能丢失，ensureTopBar 会重新调用） */
    createTopBar() {
        const element = this.addTopBar({
            icon: "iconList",
            title: "桌面待办",
            position: "right",
            callback: () => {
                // 顶栏点击作为「用户主动标记」：强制留一条诊断快照
                this.debugLog("mark: topbar clicked");
                this.forceDiag();
                this.showWindow();
            },
        });
        this.topBarElement = element || null;
        this.topBarAddedAt = Date.now();
        // 立即替换（同一帧内完成，避免先闪一下内置列表图标）；再延迟幂等兜底一次
        this.applyTopBarIcon(element);
        setTimeout(() => this.applyTopBarIcon(element), 300);
    }

    /**
     * 顶栏按钮自愈（事件驱动）：思源切换主题/窗口尺寸时会重渲染顶栏（SolidJS 重建
     * #toolbar 子节点），插件动态添加的按钮会被移除——用 MutationObserver 在按钮消失时
     * 立即恢复；容器自身被重建导致观察者失效时，15 秒低频兜底一次。
     */
    startTopBarWatch() {
        this.stopTopBarWatch();
        try {
            const toolbar = document.querySelector("#toolbar");
            if (toolbar) {
                this.topBarObserver = new MutationObserver(() => this.ensureTopBar());
                this.topBarObserver.observe(toolbar, {childList: true});
            } else {
                this.debugLog("topbar observe: #toolbar not found");
            }
        } catch (e) {
            this.debugLog("topbar observe error " + String((e && e.message) || e));
        }
        this.ensureTopBar();
        this.topBarTimer = setInterval(() => this.ensureTopBar(), 15000);
    }

    stopTopBarWatch() {
        if (this.topBarObserver) {
            try {
                this.topBarObserver.disconnect();
            } catch (e) {
                // 忽略
            }
            this.topBarObserver = null;
        }
        if (this.topBarTimer) {
            clearInterval(this.topBarTimer);
            this.topBarTimer = null;
        }
    }

    ensureTopBar() {
        try {
            if (this.topBarElement && this.topBarElement.nodeType === 1 && document.contains(this.topBarElement)) {
                this.applyTopBarIcon(this.topBarElement);
                return;
            }
            // addTopBar 返回值失效：按 aria-label 找思源重建后的按钮
            const existing = document.querySelector('[aria-label="桌面待办"]');
            if (existing) {
                this.topBarElement = existing;
                this.applyTopBarIcon(existing);
                return;
            }
            // 按钮彻底丢失：重新添加（10 秒节流，避免异常情况下反复添加）
            if (Date.now() - this.topBarAddedAt < 10000) {
                return;
            }
            this.debugLog("topbar missing -> recreate");
            this.createTopBar();
        } catch (e) {
            this.debugLog("topbar ensure error " + String((e && e.message) || e));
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
        win.on("closed", () => {
            if (this.win === win) {
                this.win = null;
            }
        });
        win.webContents.on("did-finish-load", () => this.pushState());
        win.once("ready-to-show", () => {
            if (!win.isDestroyed()) {
                // 激活显示：showInactive 会让窗口停在 z-order 顶部但从未被激活过；
                // 此时思源本来就是前台，用户点思源不会触发「激活提升 z-order」，
                // 组件会一直压在其他窗口上。激活一次后窗口才正常参与 z-order。
                win.show();
            }
        });

        try {
            const htmlPath = path.join(window.siyuan.config.system.workspaceDir, "data", "plugins", PLUGIN_NAME, "widget.html");
            let html = fs.readFileSync(htmlPath, "utf8");
            // data: URL 页面无法解析 `<script src="相对路径">`：把 filter-icons.js 内联进去
            try {
                const iconsPath = path.join(path.dirname(htmlPath), "filter-icons.js");
                const iconsJs = fs.readFileSync(iconsPath, "utf8");
                html = html.replace('<script src="filter-icons.js"></script>', () => "<script>\n" + iconsJs + "\n</script>");
            } catch (e) {
                // 缺少外置图标文件时保持原样
            }
            win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html));
        } catch (e) {
            win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(
                "<html><body style='background:#1e1f24;color:#eee;font-family:sans-serif;padding:20px'>" +
                "加载 widget.html 失败：" + String(e && e.message || e) + "</body></html>"
            ));
        }
        this.applyToolWindowStyle();
        // 普通窗口模式：不再挂载到桌面层（SetParent），避免层级切换时重挂父窗口造成的闪烁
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
        this.userHidden = false;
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
            // 唯一文件名：重载插件时旧 helper 进程可能还没完全退出、仍占用同名文件，
            // 固定名会让 copyFileSync 失败导致新 helper 起不来。
            const runExe = path.join(tempDir, "siyuan-todo-helper-" + mainPid + "-" + Date.now() + ".exe");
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
            // 常驻监听 helper 主动推送的事件行（如 "EVENT FG <class>(0x..)"）
            this.helperBuffer = "";
            helper.stdout.on("data", (data) => this.onHelperData(data));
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

    /**
     * 普通窗口模式：组件本身就是普通顶层窗口（无 topmost、不挂桌面层），
     * 点击时由系统正常激活、失焦后正常被其他窗口盖住，不需要在「桌面层/顶层」之间切换。
     * 保留方法以兼容渲染进程的 input:mode 消息（无实际动作）。
     */
    async setTopLevelMode(want) {
        if (!this.win || this.win.isDestroyed()) {
            return true;
        }
        if (want) {
            // 点击输入框时确保窗口激活（普通窗口点击通常已自动激活，这里兜底）
            this.win.focus();
        }
        return true;
    }

    /**
     * 监听思源自身窗口的显示状态变化（仅用于诊断日志）。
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
            const onMinimize = () => {
                this.debugLog("event: siyuan minimize");
            };
            const onRestore = () => {
                this.debugLog("event: siyuan restore");
            };
            const onShow = () => {
                this.debugLog("event: siyuan show");
            };
            const onHide = () => {
                this.debugLog("event: siyuan hide");
            };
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

    /** 启动时记录环境信息，方便定位系统/版本相关问题 */
    logEnv() {
        try {
            const windows = typeof process.getSystemVersion === "function" ? process.getSystemVersion() : "?";
            const electron = process.versions && process.versions.electron ? process.versions.electron : "?";
            const {screen} = this.electronMain;
            const display = screen.getPrimaryDisplay();
            this.debugLog("env: windows=" + windows + " electron=" + electron +
                " dpr=" + display.scaleFactor + " workArea=" + JSON.stringify(display.workArea) +
                " displays=" + screen.getAllDisplays().length);
        } catch (e) {
            this.debugLog("env: error " + String((e && e.message) || e));
        }
    }

    /**
     * 事件驱动：helper 用 SetWinEventHook(EVENT_SYSTEM_FOREGROUND) 推送前台窗口变化、
     * 用 WH_KEYBOARD_LL 推送 Win+D 按键，这里按行解析（与命令响应共用 stdout，
     * 命令响应由 helperCommand 的临时监听处理）。
     */
    onHelperData(data) {
        try {
            this.helperBuffer = (this.helperBuffer || "") + String(data);
            const lines = this.helperBuffer.split("\n");
            this.helperBuffer = lines.pop() || "";
            for (const line of lines) {
                const text = line.trim();
                if (text.indexOf("EVENT FG ") === 0) {
                    this.handleForeground(text.slice("EVENT FG ".length));
                } else if (text === "EVENT WIND") {
                    this.onWinDPressed();
                } else if (text === "EVENT REORDER") {
                    this.onDesktopReorder();
                } else if (text.indexOf("HOOK KB ") === 0) {
                    this.debugLog("helper " + text);
                }
            }
        } catch (e) {
            // 忽略
        }
    }

    /**
     * 桌面 z-order 重排（Win+D 显示/恢复桌面动画结束）：状态已稳定，立即纠正确认。
     * 一次切换可能触发多次事件，40ms 去抖合并成一次查询。
     */
    onDesktopReorder() {
        if (this.reorderWaitTimer) {
            clearTimeout(this.reorderWaitTimer);
            this.reorderWaitTimer = null;
        }
        // 动画结束，解除保护期
        this.windAnimUntil = 0;
        this.kickStatePolling();
        if (this.reorderPendingTimer) {
            return;
        }
        this.reorderPendingTimer = setTimeout(() => {
            this.reorderPendingTimer = null;
            this.checkDesktopState("reorder");
        }, 40);
    }

    /**
     * Win+D 按键（helper 低级键盘钩子推送）。
     * Win+D 是 toggle：按下瞬间就能确定意图 = 当前状态取反。
     * 先乐观翻转立即生效（桌面动画期间组件已在正确层级，不用等动画结束），
     * 动画期间暂停轮询（中间态会覆盖乐观值），由 REORDER（动画结束）或 1s 超时纠正确认。
     */
    onWinDPressed() {
        this.debugLog("wind pressed");
        this.applyDesktopTopmost(!this.desktopTopmost, "wind-optimistic");
        // 保护期：桌面切换动画期间（实测最长 ~570ms）状态查询都是中间态，
        // 不轮询也不响应前台事件，避免覆盖乐观值；REORDER（动画结束）或 1s 超时后恢复。
        this.windAnimUntil = Date.now() + 1000;
        if (this.reorderWaitTimer) {
            clearTimeout(this.reorderWaitTimer);
        }
        this.reorderWaitTimer = setTimeout(() => {
            this.reorderWaitTimer = null;
            this.windAnimUntil = 0;
            this.kickStatePolling();
        }, 1000);
    }

    /** 设置组件层级：show=true 固定在桌面最前（topmost），false 贴回桌面层 */
    applyDesktopTopmost(show, source) {
        if (!this.win || this.win.isDestroyed() || this.userHidden) {
            return;
        }
        if (show === this.desktopTopmost) {
            return;
        }
        this.desktopTopmost = show;
        let hwnd;
        try {
            hwnd = this.getHwnd(this.win);
        } catch (e) {
            return;
        }
        this.helperCommand("TOPMOST " + hwnd + " " + (show ? "1" : "0"), (ok, text) => {
            this.debugLog("showdesktop=" + show + " (" + source + ") -> topmost " + (show ? 1 : 0) + " : " + String(text || "").trim());
        });
        if (show) {
            try {
                this.win.show();
            } catch (e) {
                // 忽略
            }
        }
    }

    /**
     * 快速状态轮询窗口：操作后 4 秒内每 120ms 查一次桌面状态。
     * 新操作只重置窗口起点（延续、不累加），窗口到期后：
     *   - 仍处于「显示桌面」（topmost）=> 降级为慢速兜底（点击按钮恢复无事件）
     *   - 已恢复 => 立即停止，不会常驻
     */
    kickStatePolling() {
        // Win+D 动画保护期内不轮询（查询到的是中间态，会覆盖乐观值）
        if (this.windAnimUntil && Date.now() < this.windAnimUntil) {
            return;
        }
        this.statePollingUntil = Date.now() + STATE_POLL_WINDOW_MS;
        if (this.statePollTimer) {
            return;
        }
        this.statePollCount = 0;
        this.statePollTimer = setInterval(() => this.statePollTick(), STATE_POLL_FAST_INTERVAL);
    }

    statePollTick() {
        this.statePollCount = (this.statePollCount || 0) + 1;
        if (Date.now() < this.statePollingUntil) {
            this.checkDesktopState("poll");
            return;
        }
        if (this.desktopTopmost) {
            // 显示桌面期间慢速兜底（约 480ms 一次）
            if (this.statePollCount % STATE_POLL_SLOW_EVERY === 0) {
                this.checkDesktopState("poll");
            }
            return;
        }
        this.stopStatePolling();
    }

    stopStatePolling() {
        if (this.statePollTimer) {
            clearInterval(this.statePollTimer);
            this.statePollTimer = null;
        }
    }

    /**
     * 查询 helper：当前是否处于「显示桌面」状态。
     * 显示桌面 => 组件 topmost 固定在桌面最前；
     * 恢复     => 取消 topmost 并贴回桌面层（被应用窗口正常盖住）。
     */
    checkDesktopState(source) {
        if (!this.win || this.win.isDestroyed() || this.userHidden) {
            if (source === "poll") {
                this.stopStatePolling();
            }
            return;
        }
        let hwnd;
        try {
            hwnd = this.getHwnd(this.win);
        } catch (e) {
            return;
        }
        this.helperCommand("SHOWDESKTOP " + hwnd, (ok, text) => {
            const m = String(text || "").match(/OK\s+([01])/);
            if (!m) {
                this.debugLog("showdesktop failed (" + source + "): " + String(text || "").trim());
                return;
            }
            const show = m[1] === "1";
            this.applyDesktopTopmost(show, source);
        });
    }

    /**
     * 前台窗口变化（点桌面 / 切应用 / 点组件 / 点任务栏）：
     * 立即查一次（触发式，通常 0ms 生效）+ 快速轮询兜底（中间态纠正）。
     */
    handleForeground(info) {
        if (!info) {
            return;
        }
        // Win+D 动画保护期内忽略前台事件（桌面切换会产生一串中间态前台变化）
        if (this.windAnimUntil && Date.now() < this.windAnimUntil) {
            return;
        }
        this.checkDesktopState("fg");
        this.kickStatePolling();
    }

    /** 启动时查询一次当前桌面状态，并开启快速轮询窗口；之后由 EVENT FG / EVENT WIND 触发 */
    startDesktopKeeper() {
        this.stopDesktopKeeper();
        if (!this.helper) {
            return;
        }
        this.checkDesktopState("init");
        this.kickStatePolling();
    }

    stopDesktopKeeper() {
        if (this.reorderPendingTimer) {
            clearTimeout(this.reorderPendingTimer);
            this.reorderPendingTimer = null;
        }
        if (this.reorderWaitTimer) {
            clearTimeout(this.reorderWaitTimer);
            this.reorderWaitTimer = null;
        }
        this.windAnimUntil = 0;
        this.stopStatePolling();
    }

    /** 诊断快照巡检：默认 3 秒一次，只在关键状态变化时写日志（拖动窗口引起的 rect 变化忽略） */
    startDiagWatch() {
        this.stopDiagWatch();
        this.lastDiag = null;
        this.diagTimer = setInterval(() => this.checkDiag(false), DIAG_INTERVAL);
    }

    stopDiagWatch() {
        if (this.diagTimer) {
            clearInterval(this.diagTimer);
            this.diagTimer = null;
        }
    }

    checkDiag(force) {
        if (!this.win || this.win.isDestroyed() || !this.helper) {
            return;
        }
        if (this.diagChecking) {
            return;
        }
        let hwnd;
        try {
            hwnd = this.getHwnd(this.win);
        } catch (e) {
            return;
        }
        this.diagChecking = true;
        this.helperCommand("DIAG " + hwnd, (ok, response) => {
            if (!ok || !response) {
                return;
            }
            const line = String(response).trim();
            if (!force && line === this.lastDiag) {
                return;
            }
            this.lastDiag = line;
            this.debugLog("diag: " + line);
        }).then(() => {
            this.diagChecking = false;
        }, () => {
            this.diagChecking = false;
        });
    }

    /** 手动标记（顶栏点击 / 快捷键）时强制写一条诊断快照 */
    forceDiag() {
        this.checkDiag(true);
    }

    /** 注册诊断快捷键：用户遇到「点不动」时按一下，日志里留一条完整快照。
     *  依次尝试多个组合，避免被其他软件占用（全局快捷键注册失败很常见）。 */
    registerDiagHotkey() {
        const candidates = ["Control+Alt+D", "Control+Alt+Shift+D", "Control+Shift+F12"];
        try {
            const {globalShortcut} = this.electronMain;
            for (const combo of candidates) {
                let ok = false;
                try {
                    ok = globalShortcut.register(combo, () => {
                        this.debugLog("mark: hotkey " + combo);
                        this.forceDiag();
                    });
                } catch (e) {
                    ok = false;
                }
                if (ok) {
                    this.diagHotkey = combo;
                    this.debugLog("hotkey: " + combo + " registered");
                    return;
                }
            }
            this.debugLog("hotkey: all candidates register-failed (" + candidates.join(", ") + ")");
        } catch (e) {
            this.debugLog("hotkey: error " + String((e && e.message) || e));
        }
    }

    unregisterDiagHotkey() {
        try {
            const {globalShortcut} = this.electronMain;
            if (this.diagHotkey) {
                globalShortcut.unregister(this.diagHotkey);
            }
        } catch (e) {
            // 忽略
        }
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
        on("refresh", async () => {
            // 手动刷新先触发思源云同步，拉取其他端最新数据；未配置 / 离线 / 同步中失败则忽略
            try {
                await fetchSyncPost("/api/sync/performSync", {});
            } catch (e) {
                // 忽略，继续读本地
            }
            return this.getState();
        });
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
            // 普通窗口：直接按增量移动（不需要先提权到顶层）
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
            // 用户主动隐藏：标记后 HideWatch 不再把它当作 Win+D 拉回显示
            this.userHidden = true;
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
            // 初始化 / 启动修复放后台执行，不阻塞首次读取；完成后重新读取并推送刷新
            if (!this.fieldsInitialized && !this.fieldsInitializing) {
                this.fieldsInitializing = true;
                this.initializeFields(false)
                    .catch(() => {
                        // 忽略初始化失败
                    })
                    .finally(() => {
                        this.fieldsInitializing = false;
                        this.pushState();
                    });
            }
            const result = await this.fetchAvRows();
            const tasks = this.parseTasks(result && result.data);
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

        // 1.5 字段类型校正：已存在的字段类型与预期不符时改过来（保留可转换的数据）
        let typeFixed = false;
        for (const field of REQUIRED_FIELDS) {
            const existing = keys.find((key) => key.name === field.name);
            if (!existing || existing.type === field.type) {
                continue;
            }
            try {
                const txRes = await fetchSyncPost("/api/transactions", {
                    reqId: Date.now(),
                    session: PLUGIN_NAME,
                    app: PLUGIN_NAME,
                    transactions: [{
                        doOperations: [{
                            action: "updateAttrViewCol",
                            id: existing.id,
                            avID: ids.avID,
                            name: field.name,
                            type: field.type,
                        }],
                        undoOperations: [],
                    }],
                });
                if (txRes.code === 0) {
                    typeFixed = true;
                    this.debugLog("column type fixed: " + field.name + " -> " + field.type);
                }
            } catch (e) {
                // 改类型失败忽略
            }
        }
        if (typeFixed) {
            data = await this.readAttributeView(ids);
            keys = ((data && data.av && data.av.keyValues) || [])
                .map((item) => item.key).filter(Boolean);
            primary = keys.find((key) => key.type === "block");
        }

        // 1.6 主键字段名固定为「任务标题」：思源新建数据库默认叫「主键」
        if (primary && primary.name !== "任务标题") {
            try {
                const txRes = await fetchSyncPost("/api/transactions", {
                    reqId: Date.now(),
                    session: PLUGIN_NAME,
                    app: PLUGIN_NAME,
                    transactions: [{
                        doOperations: [{
                            action: "updateAttrViewCol",
                            id: primary.id,
                            avID: ids.avID,
                            name: "任务标题",
                            type: "block",
                        }],
                        undoOperations: [],
                    }],
                });
                if (txRes.code === 0) {
                    primary.name = "任务标题";
                    this.debugLog("primary key renamed: 任务标题");
                }
            } catch (e) {
                // 改名失败忽略
            }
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
            // 字段排版无需处理，但启动数据修复（空状态/旧状态/脏优先级/旧选项）每次都要跑
            await this.runStartupRepairs(ids);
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

        // 5. 启动数据修复：状态/优先级归一 + 选项清理
        await this.runStartupRepairs(ids);
    }

    /** 启动数据修复（幂等）：状态归一、优先级补齐、选项清理。每次启动都执行。 */
    async runStartupRepairs(ids) {
        // 5. 状态两态对齐：空值 / 旧值 / 脏值统一归一，已取消 → 已完成
        try {
            await this.migrateLegacyStatus(ids);
        } catch (e) {
            // 迁移失败不阻塞启动
        }
        // 5.1 补齐空 / 脏优先级：统一写「低」，保证行首色条完整
        try {
            await this.migrateLegacyPriority(ids);
        } catch (e) {
            // 补齐失败不阻塞启动
        }
        // 5.2 校验截止日期：非法时间戳清空
        try {
            await this.migrateInvalidDates(ids);
        } catch (e) {
            // 日期校验失败不阻塞启动
        }
        // 6. 标准化状态/优先级选项：先删除旧选项，再更新白名单
        try {
            await this.fixOptionColors(ids);
        } catch (e) {
            // 选项校正失败不影响功能
        }
    }

    /**
     * 启动时校验截止日期：非数字 / 非正数 / 超过 2100 的时间戳清空。
     * 创建时间、更新时间是思源的 created / updated 系统字段，由内核维护，不需要校验。
     */
    async migrateInvalidDates(ids) {
        let data;
        try {
            data = await this.readAttributeView(ids);
        } catch (e) {
            return;
        }
        const keyValues = (data && data.av && data.av.keyValues) || [];
        const dueKV = keyValues.find((kv) => kv.key && kv.key.name === "截止日期");
        const primaryKV = keyValues.find((kv) => kv.key && kv.key.type === "block");
        if (!dueKV || !dueKV.key || !dueKV.key.id || !primaryKV) {
            return;
        }
        const dueKeyID = dueKV.key.id;
        const dueOf = (blockID) => {
            for (const value of dueKV.values || []) {
                if ((value.blockID || value.id) === blockID) {
                    return value;
                }
            }
            return null;
        };
        const maxTs = new Date(2100, 0, 1).getTime();
        let fixed = 0;
        for (const value of primaryKV.values || []) {
            const blockID = value.blockID || value.id;
            if (!blockID) {
                continue;
            }
            const cell = dueOf(blockID);
            const date = cell && cell.date;
            if (!date || !date.isNotEmpty) {
                continue;
            }
            const ts = Number(date.content);
            if (Number.isFinite(ts) && ts > 0 && ts <= maxTs) {
                continue;
            }
            try {
                await this.setCell(ids, dueKeyID, blockID, {
                    type: "date",
                    date: {content: 0, isNotEmpty: false},
                });
                fixed += 1;
            } catch (e) {
                // 单条失败跳过
            }
        }
        if (fixed > 0) {
            console.log("[siyuan-todo-widget] 日期校验：清理 " + fixed + " 条非法截止日期");
        }
    }

    /**
     * 启动时把旧状态对齐到两态：
     * 延迟 / 进行中 → 待处理；已取消 → 已完成。
     * 幂等：合法值与空值不动；单条失败跳过，不影响其他行。
     */
    async migrateLegacyStatus(ids) {
        let data;
        try {
            data = await this.readAttributeView(ids);
        } catch (e) {
            return;
        }
        const keyValues = (data && data.av && data.av.keyValues) || [];
        const statusKV = keyValues.find((kv) => kv.key && kv.key.name === STATUS_KEY_NAME);
        const primaryKV = keyValues.find((kv) => kv.key && kv.key.type === "block");
        if (!statusKV || !statusKV.key || !statusKV.key.id || !primaryKV) {
            return;
        }
        const statusKeyID = statusKV.key.id;
        // 以主键行集合遍历：空状态的行不会出现在 statusKV.values 里
        const statusOf = (blockID) => {
            for (const value of statusKV.values || []) {
                if ((value.blockID || value.id) === blockID) {
                    return statusText(value);
                }
            }
            return "";
        };
        let migrated = 0;
        for (const value of primaryKV.values || []) {
            const blockID = value.blockID || value.id;
            if (!blockID) {
                continue;
            }
            const current = statusOf(blockID);
            // 合法值跳过；空值 / 旧状态 / 脏值统一归一
            if (current === STATUS_TODO || current === STATUS_DONE) {
                continue;
            }
            const target = current === STATUS_CANCELLED ? STATUS_DONE : STATUS_TODO;
            try {
                await this.setCell(ids, statusKeyID, blockID, {
                    type: "select",
                    mSelect: [{content: target, color: STATUS_COLORS[target] || "4"}],
                });
                migrated += 1;
            } catch (e) {
                // 单条迁移失败跳过
            }
        }
        if (migrated > 0) {
            console.log("[siyuan-todo-widget] 状态对齐：迁移 " + migrated + " 条旧状态");
        }
    }

    /**
     * 启动时补齐空优先级：优先级为空的任务统一写「低」，保证行首色条完整。
     * 幂等：已有值的跳过；单条失败不影响其他行。
     */
    async migrateLegacyPriority(ids) {
        let data;
        try {
            data = await this.readAttributeView(ids);
        } catch (e) {
            return;
        }
        const keyValues = (data && data.av && data.av.keyValues) || [];
        const priorityKV = keyValues.find((kv) => kv.key && kv.key.name === "优先级");
        const primaryKV = keyValues.find((kv) => kv.key && kv.key.type === "block");
        if (!priorityKV || !priorityKV.key || !priorityKV.key.id || !primaryKV) {
            return;
        }
        const priorityKeyID = priorityKV.key.id;
        const priorityOf = (blockID) => {
            for (const value of priorityKV.values || []) {
                if ((value.blockID || value.id) === blockID) {
                    return statusText(value);
                }
            }
            return "";
        };
        let migrated = 0;
        for (const value of primaryKV.values || []) {
            const blockID = value.blockID || value.id;
            if (!blockID) {
                continue;
            }
            const current = priorityOf(blockID);
            // 合法值跳过；空值或脏值（乱码等非「高/中/低」）统一写回「低」
            if (current && VALID_PRIORITIES.indexOf(current) >= 0) {
                continue;
            }
            try {
                await this.setCell(ids, priorityKeyID, blockID, {
                    type: "select",
                    mSelect: [{content: "低", color: PRIORITY_COLORS["低"] || "5"}],
                });
                migrated += 1;
            } catch (e) {
                // 单条失败跳过
            }
        }
        if (migrated > 0) {
            console.log("[siyuan-todo-widget] 优先级对齐：补齐 " + migrated + " 条空优先级");
        }
    }

    /** 标准化「状态」「优先级」选项（含颜色）：状态两态、优先级三种 */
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
            const statusOptions = [
                {name: "待处理", color: "3", desc: ""},
                {name: "已完成", color: "4", desc: ""},
            ];
            // updateAttrViewColOptions 只合并不删除：旧选项（延迟/已取消/脏选项）先逐个移除
            for (const option of statusKey.options || []) {
                if (statusOptions.every((item) => item.name !== option.name)) {
                    operations.push({
                        action: "removeAttrViewColOption",
                        id: statusKey.id,
                        avID: ids.avID,
                        data: option.name,
                    });
                }
            }
            operations.push({
                action: "updateAttrViewColOptions",
                id: statusKey.id,
                avID: ids.avID,
                data: statusOptions,
            });
        }

        const priorityKey = keys.find((item) => item.name === "优先级");
        if (priorityKey) {
            const priorityOptions = [
                {name: "高", color: "1", desc: ""},
                {name: "中", color: "2", desc: ""},
                {name: "低", color: "5", desc: ""},
            ];
            for (const option of priorityKey.options || []) {
                if (priorityOptions.every((item) => item.name !== option.name)) {
                    operations.push({
                        action: "removeAttrViewColOption",
                        id: priorityKey.id,
                        avID: ids.avID,
                        data: option.name,
                    });
                }
            }
            operations.push({
                action: "updateAttrViewColOptions",
                id: priorityKey.id,
                avID: ids.avID,
                data: priorityOptions,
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
                const status = pickStatus(payload.status);
                await this.setCell(ids, fields[STATUS_KEY_NAME], id, {
                    type: "select",
                    mSelect: [{content: status, color: STATUS_COLORS[status] || "1"}],
                });
            }
            if (payload.priority) {
                const priority = pickPriority(payload.priority);
                await this.setCell(ids, fields["优先级"], id, {
                    type: "select",
                    mSelect: [{content: priority, color: PRIORITY_COLORS[priority] || "1"}],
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
        const statusValue = pickStatus((payload && payload.status) || STATUS_TODO);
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
            const priority = pickPriority(payload.priority);
            await this.setCell(ids, fields["优先级"], fresh.id, {
                type: "select",
                mSelect: [{content: priority, color: PRIORITY_COLORS[priority] || "1"}],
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
            // 立即补默认字段（状态「待处理」、优先级「低」），与详情新建保持一致；
            // 不补优先级会导致新行缺少行首优先级色条
            try {
                await this.applyNewRowFields(ids, text, {priority: "低"});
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
