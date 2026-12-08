# 桌面待办（Desktop Todo）

在 Windows 桌面常驻一个悬浮待办清单，数据存在**思源数据库（属性视图）**里，随思源云同步。

![preview](preview.png)

## 功能

- 桌面悬浮窗：挂在桌面层，**Win+D 不收起、不盖其他窗口**；点击窗口提权到顶层可输入，失焦自动挂回桌面层
- 底部输入框回车快速添加任务；`↗` 打开详情面板（标题 / 内容 / 截止日期 / 优先级 / 状态）
- 勾选圆环 = 完成任务；列表按创建时间倒序，新任务在最前
- 筛选：全部 / 今天到期 / 近七天 / 高·中·低优先级（左上角标题显示当前筛选）
- 主题跟随思源外观（暗色 / 亮色），窗口位置和尺寸自动记忆
- 每 30 秒自动同步一次；添加 / 完成 / 刷新等操作立即生效

## 安装

### 插件集市（推荐）

思源 → 设置 → 集市 → 插件 → 搜索「**桌面待办**」→ 安装 → 启用。

### 手动安装

下载 [Release](https://github.com/Pius-x/siyuan-todo-widget/releases) 里的 `package.zip`，解压到：

```
<思源工作空间>/data/plugins/siyuan-todo-widget/
```

重启思源 → 设置 → 集市 → 已下载 → 启用「桌面待办」。

## 配置（一次性）

1. 在思源里新建文档，插入一个**数据库**（输入 `/数据库`）
2. 右键数据库块标 → **复制** → **ID**
3. 悬浮窗右上角 `⋯` → 设置 → 粘贴「任务数据库块 ID」→ 保存
4. 插件会自动创建字段（状态 / 优先级 / 截止日期 / 内容 / 创建时间 / 更新时间）并排好视图与看板分组；乱掉后可用「初始化数据库字段」一键恢复

## 数据与同步

- 任务保存在思源数据库（`data/storage/av/`），**随思源云同步**
- 移动端打开该数据库所在文档即可查看、编辑任务，看板使用思源原生数据库看板
- 插件**不向任何外部服务发送数据**，只读写本机思源 API（`127.0.0.1:6806`）

## 平台与安全说明

- **仅支持 Windows 桌面端**（依赖桌面层窗口与原生辅助进程）
- 插件会启动附带的 `siyuan-todo-helper.exe`（源码见 [`helper/Program.cs`](helper/Program.cs)，可用 `build-helper.bat` 自行编译）用于窗口层级切换，约 1ms；helper 不可用时自动回退到 PowerShell 脚本（`desktop-layer.ps1` / `win-style.ps1`）
- 悬浮窗通过 Electron `@electron/remote` 创建（与思源插件机制一致）

## 已知限制

- 桌面层模式会遮挡窗口所在区域的桌面图标（该层级的固有行为）
- 不支持 Linux / macOS / 移动端

## 开发

```bash
# 重新编译 helper（需要 .NET Framework csc）
build-helper.bat

# 生成发布包 dist/package.zip（发 GitHub Release 用）
powershell -NoProfile -ExecutionPolicy Bypass -File build-release.ps1
```

## License

[MIT](LICENSE)
