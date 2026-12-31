# ADR-009：任务审批工作流、站内通知、附件与账号注销的本地实现

日期：2026-12-31
状态：已接受

## 背景

`000_tasks` 迁移与 `TaskDTO`/`GatewayOutboundEvent` 合同已在仓库中，但缺少任务服务、API 路由、Gateway 执行和前端页面；同时站内通知、好友备注、消息搜索/撤回、登录会话管理和账号注销是 PRD/功能规格中要求但尚未落地的能力。

## 决策

1. **任务审批**
   - `POST /v1/tasks` 在单个事务中创建 `task_request` 消息、`tasks`、`task_approvals`、`task_events(requested)`；`clientMessageId` 幂等返回原任务。
   - 创建任务必须同时满足：会话成员、未被拉黑、好友关系存续、目标 Agent 属于对方且存在、分享授权 `allowedTypes` 包含 `task_request`。
   - 只有接收方所有者可以 `POST /v1/tasks/:id/approval`；批准前任务不会进入 Gateway 队列。Gateway 主动上报未审批任务的 `task_update` 会被拒绝并写审计。
   - 状态机：`awaiting_approval → queued → processing → completed/failed/cancelled`，以及 `awaiting_approval → rejected/expired/cancelled`。终态不可逆，迟到的 Gateway 事件被忽略。
   - 批准后若 Gateway 在线则下发 `deliver_task`，离线保持 `queued` 并在重连 `ready.pendingTaskIds` 与补投中下发；`scope.tools` 为 `read_files`/`shell`，`allowedPaths` 拒绝 `..` 路径片段，`timeoutSeconds` 限制 5–600 秒。
   - 撤销分享、删除 Agent/好友、拉黑、解绑设备、注销账号都会取消相关未完成任务并向 Gateway 发送 `cancel_task`。
   - Echo 演示 Adapter 完成任务时明确声明“未执行任何本地工具或文件操作”，不伪造真实执行。

2. **Gateway 任务执行**
   - 本机配置 `taskCommand/taskArgs/taskCwd/allowedTools/taskTimeoutMs`；未配置 `taskCommand` 或声明工具超出 `allowedTools` 时明确回传失败错误码。
   - 子进程输入 `{taskId, goal, scope, expiresAt}`，超时终止并回传 `TASK_TIMEOUT`；取消终止并回传 `cancelled`；进程内按 `taskId` 去重。

3. **站内通知 / 好友备注 / 搜索 / 撤回 / 会话 / 注销**
   - 新增 `notifications`、`friend_remarks` 表和 `messages.recalled_at` 列（`000_p1`）。
   - 通知在好友申请/接受/拒绝、任务审批请求/批准/拒绝/完成/失败/取消时写入，只能本人读取/标已读。
   - 好友备注为单方私有数据，仅好友可设置，仅设置者本人及会话列表可见。
   - 消息搜索仅限当前用户为成员的会话且排除已撤回消息；撤回仅发送者本人、普通文本、2 分钟时间窗内，撤回后正文替换为“消息已撤回”。
   - 新增 `/v1/me/sessions` 列表/撤销；`DELETE /v1/me` 需密码确认，撤销所有会话/设备/分享/好友/通知并匿名化用户，保留会话历史但显示“已删除用户”。

4. **附件**
   - 因新增 npm 依赖受网络限制，采用 JSON Base64 上传（`POST /v1/attachments`，路由级 8MB bodyLimit，解码后 ≤ 5MB），无额外依赖。
   - 允许 MIME：PNG/JPEG/GIF/WebP/PDF/TXT；文件名去路径与控制字符；内容写入 `MESH_STORAGE_DIR`（默认 `apps/api/storage/`，gitignore 排除）。
   - 附件消息类型 `attachment` 仅可发送给好友本人；上传者本人绑定消息后不可复用；下载需认证，且校验会话成员、好友关系与拉黑状态；响应带 `nosniff`、`Content-Disposition: attachment`、`Cache-Control: private, no-store`。
   - 当前限制：每消息单附件、非流式上传、无对象存储/加密静态存储；生产需替换为对象存储与短期签名 URL。

5. **数据库初始化**
   - 由于 SQLite 不支持 `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`，`db:init` 改为 `apps/api/scripts/db-init.mjs`（Node 22 `node:sqlite`）按顺序执行迁移并跳过已存在列的 ALTER，保持可重复执行。

## 影响

- 所有新接口保持 `/v1` 现有风格；`MessageDTO`、`ConversationSummary`、`FriendEntry`、`TaskDTO` 仅新增可选字段，向后兼容。
- 测试使用临时 SQLite 与临时附件目录；新增 `tests/tasks.test.ts`、`tests/features.test.ts`、`tests/attachments.test.ts`。
- 当时仍未实现：Provider OAuth 身份关联、通知渠道偏好、审计查询界面、多附件/对象存储、群聊、E2EE、Tauri 桌面壳、生产 PostgreSQL/Redis 部署。其中通知偏好、审计查询/导出、任务重试新 attempt、任务产物、多附件与分片上传已由 ADR-010 补齐；其余项仍保持未实现。

## 回滚

- 新表/列均可通过降级 Prisma schema 并保留数据；路由与前端页面可独立回退，不影响既有文本消息与好友流程。
