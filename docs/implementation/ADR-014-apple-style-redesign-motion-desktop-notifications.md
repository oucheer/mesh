# ADR-014：Apple 风格界面重构、动效系统与浏览器桌面通知

- 日期：2026-12-31
- 状态：已实施
- 关联：`docs/21-开源复用与集成调研.md`、`apps/web/src/styles.css`、`apps/web/src/desktopNotifications.ts`、`apps/web/src/components/CommandPalette.tsx`

## 1. 背景

Web 前端此前采用中性灰底 + 直角边框卡片的功能性样式，信息层级偏平、交互反馈较少。本轮目标：

1. 界面重构为对齐 Apple 官网/Apple HIG 的视觉语言：中性浅色底、SF Pro 字体栈、大标题排版、毛玻璃半透明卡片、圆角与留白层级。
2. 增加多维交互动效：页面切换、面板与列表错峰进入、消息气泡弹入、按钮按压、开关滑块、实时连接呼吸点、⌘K 快速跳转面板。
3. 按“先查开源再决定自研/集成”的方式推进未实现功能；本轮落地一个真实缺口：浏览器桌面通知。

## 2. 决策

### 2.1 视觉系统（纯 CSS Design Tokens）

- 所有颜色、圆角、阴影、字体、缓动集中在 `apps/web/src/styles.css` 的 `:root` 变量中，不引入 Tailwind/组件库。
- 字体栈优先使用 Apple 平台原生 `SF Pro Display / SF Pro Text`，Windows/Android 回退 `Inter / Segoe UI Variable / PingFang SC / HarmonyOS Sans SC / Microsoft YaHei`；标题启用负字距，正文保持舒适行高。
- 毛玻璃表面使用 `background: rgba(255,255,255,0.62)` + `backdrop-filter: saturate(180%) blur(26px)` + 1px 高光边框；底层由 `AmbientBackdrop` 渲染 4 个缓慢漂浮的柔光球，为玻璃提供可感知的色彩层次。
- 桌面端保留左侧悬浮玻璃侧栏并按“沟通 / 自动化 / 安全 / 账户”分组；移动端（≤760px）自动切换为底部悬浮 Tab Bar，页面底部预留安全间距。
- 所有动效在 `prefers-reduced-motion: reduce` 下自动关闭。

### 2.2 动效系统（零运行时依赖）

- `viewEnter / panelIn / listIn / msgIn / floatIn / paletteIn / overlayIn / orbFloat / loadingPulse / pulseDot / badgePop` 共 11 组关键帧。
- 面板按 `:nth-child` 错峰延迟；列表项、审计行、时间线随挂载渐入；侧栏图标、按钮、开关带按压/悬停反馈。
- 页面切换通过 `<div className="view-stage" key={view}>` 触发重新挂载动画。
- 不引入 `motion` 等动画库：本轮效果可由 CSS 完整表达且零包体增量；后续需要手势/布局动画时再评估。

### 2.3 ⌘K 快速跳转

- 新增 `CommandPalette`：`⌘K / Ctrl+K` 全局唤起，输入过滤页面，`↑/↓` 选择、`Enter` 跳转、`Esc` 或点击遮罩关闭；模块加载时自动聚焦输入框、滚动到当前选中项。
- 命令仅包含客户端导航，不新增任何后端接口或权限面。

### 2.4 浏览器桌面通知（真实功能补齐）

- 采用 Web Notifications API，无新增 npm 依赖；偏好以 `mesh.desktop-notifications=on/off` 存在当前浏览器 `localStorage`，不上传服务器。
- 设置页“通知偏好”新增 iOS 风格开关：开启时调用 `Notification.requestPermission()`；仅当权限为 `granted` 时写入偏好。浏览器不支持或用户拒绝时展示明确提示，引导到浏览器站点设置。
- 触发链路：现有 WebSocket 事件 `notifications.updated` → 客户端拉取 `/v1/notifications?limit=5` → 仅当未读数较上次增加且存在未读项时，调用 `showDesktopNotification(title, body)`；点击通知聚焦窗口并跳转通知页。被通知偏好过滤的事件不会产生站内通知，因此也不会触发桌面通知。
- 该能力是浏览器客户端的行为，不写入 `notification_preferences`，也不改变服务端渠道语义（站内 / Webhook 仍由服务端管理）。

## 3. 安全与隐私

- 桌面通知仅在用户显式开启且浏览器已授权时触发；默认关闭。
- 通知内容来自已鉴权的 `/v1/notifications` 响应，不包含消息正文或未授权数据；本地偏好不含任何敏感信息。
- 未新增接口、未改变鉴权与审计；未对闭源应用做逆向工程，开源调研与许可证说明见 `docs/21`。

## 4. 验证

- `pnpm --filter @mesh/web typecheck` 通过。
- `pnpm --filter @mesh/web build` 通过（详见交付说明）。
- 使用无头 Edge 实测（本地 dev server + 真实 API）：
  - 登录/注册页、会话页、好友页、任务页、Agent 页、设置页、通知页、安全日志、管理审计在桌面与移动视口下渲染正常；
  - ⌘K 面板可唤起、过滤、键盘选择与跳转；
  - 桌面通知开关可将 `mesh.desktop-notifications` 置为 `on`；通过另一用户发起真实好友申请触发 `notifications.updated` 后，客户端成功构造标题为“新的好友申请”的桌面通知（测试中替换 `Notification` 为记录桩进行断言）。
