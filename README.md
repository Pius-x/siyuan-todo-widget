# 桌面待办（Desktop Todo）

在 Windows 桌面常驻一个悬浮待办清单，数据存思源数据库（属性视图），随思源云同步。

## 功能特点

- **桌面常驻**：独立悬浮窗，最小化思源也能查看、勾选；Win+D 显示桌面时自动置顶
- **轻重缓急**：行首优先级色条（高红 / 中橙 / 低灰），行尾截止日期徽标（逾期红 / 今天绿 / 明天橙 / 未来灰）
- **两种添加方式**：快捷任务输入标题回车即添加；复杂任务展开详情，补齐内容、截止日期与优先级
- **筛选**：全部 / 今天到期 / 近七天 / 已逾期 / 无截止日期 / 高·中·低优先级
- **详情**：自绘月历、日期相对显示、优先级单旗切换、状态两态点击
- **完成与删除**：勾选圆环一键完成；删除两段式确认，避免误删
- **外观**：跟随思源暗色 / 亮色主题，位置与尺寸自动记忆
- **数据归思源**：任务就是思源数据库里的行，云同步、移动端看板、查询全部复用，只读写本机 API

## 界面预览

**任务列表** · 暗色 / 亮色

![任务列表（暗色 / 亮色）](assets/screenshot-list-pair.webp)

**新建任务** · 暗色 / 亮色

![新建任务（暗色 / 亮色）](assets/screenshot-create-pair.webp)

**详情面板** · 暗色 / 亮色

![详情面板（暗色 / 亮色）](assets/screenshot-detail-pair.webp)

**自绘月历** · 暗色 / 亮色

![自绘月历（暗色 / 亮色）](assets/screenshot-calendar-pair.webp)

**筛选菜单** · 暗色 / 亮色

![筛选菜单（暗色 / 亮色）](assets/screenshot-filter-pair.webp)

## 规划中

**安卓移动端桌面小组件**（独立项目开发中）

- 数据互通：与桌面端共用同一份思源数据库，随思源云同步
- 离线可用：本地缓存任务，离线也能查看、勾选，联网后自动同步

## 安装

思源 → 设置 → 集市 → 插件 → 搜索「**桌面待办**」→ 安装并启用。

手动安装：下载 [Release](https://github.com/Pius-x/siyuan-todo-widget/releases) 的 `package.zip`，解压到 `<工作空间>/data/plugins/siyuan-todo-widget/` 后重启思源。

## 配置（一次性）

1. 在思源新建文档，插入**数据库**（输入 `/数据库`）
2. 右键数据库块标 → **复制** → **ID**
3. 悬浮窗右上角 `⋯` → 设置 → 粘贴「任务数据库块 ID」→ 保存
4. 字段（状态 / 优先级 / 截止日期 / 内容 / 创建时间 / 更新时间）自动创建，乱掉可一键恢复

## 更新日志

### v1.2.3

- 集市图片改用 WebP 无损格式，package.zip 体积从 1.1 MB 降到 648 KB
- 赞助码缩至 800 宽，体积减半，扫码清晰度不变

### v1.2.2

- 集市详情页更新：新 banner、暗色 / 亮色界面截图
- README 重排为「功能特点 + 界面预览」，更新日志拆分至 CHANGELOG
- 新增 Bug 报告 / 功能建议反馈模板

### v1.2.1

- 任务行：展示截止日期徽标（逾期 / 今天 / 明天 / 日期），新增行首优先级色条，标题单行截断
- 筛选：新增「已逾期」「无截止日期」；筛选菜单与顶栏按钮增加图标，顶栏显示当前筛选
- 刷新：新图标与完成 / 失败反馈；状态栏显示上次刷新时间
- 详情：自绘月历替代原生日期选择器；日期按钮直接显示相对日期；优先级改为单旗循环切换
- 状态精简为「待处理 / 已完成」两态，点击切换；新建任务不显示状态
- 删除改为两段式确认，避免误删
- 详情面板增加进入 / 退出过渡动画
- 滚动条改为滚动时显示、停止后淡出
- 修复快速添加的任务缺少优先级、行首无颜色标识的问题
- 修复切换筛选时刷新时间被误刷新的问题

完整更新日志见 [CHANGELOG.md](https://github.com/Pius-x/siyuan-todo-widget/blob/main/CHANGELOG.md)。
## 反馈

遇到问题或有功能建议，欢迎反馈：

- [报告 Bug](https://github.com/Pius-x/siyuan-todo-widget/issues/new?template=bug_report.md)
- [功能建议](https://github.com/Pius-x/siyuan-todo-widget/issues/new?template=feature_request.md)

反馈 Bug 时请附上思源版本、插件版本、Windows 版本；如有日志，可附上 `<工作空间>/data/plugins/siyuan-todo-widget/debug.log` 的相关片段。

## 赞助

如果这个插件对你有帮助，可以请我喝杯咖啡：

| 支付宝 | 微信 |
|---|---|
| ![支付宝收款码](assets/donate-alipay.jpg) | ![微信赞赏码](assets/donate-wechat.jpg) |

## 说明

- 仅支持 Windows 桌面端；悬浮窗会遮挡其区域内的桌面图标（悬浮窗口的固有行为）
- 窗口层级由附带的 `siyuan-todo-helper.exe` 处理（源码见 [`helper/Program.cs`](helper/Program.cs)，可用 `build-helper.bat` 编译）

## License

[MIT](LICENSE)
