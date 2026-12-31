# ADR-010：通知偏好、安全日志、任务重试与产物、多附件与分片上传

日期：2026-12-31
状态：已接受

## 背景

ADR-009 完成后，需求追踪矩阵中仍标为未实现/部分实现的项集中在：通知渠道与类型偏好、审计日志查询/导出、任务重试新 attempt、任务结果产物（Artifact）、多附件消息、流式/分片上传与存储抽象。这些能力均在 Phase 2 或 P1 范围内，且不依赖外部 Provider 资格。

## 决策

1. **通知偏好**
   - 新增 `notification_preferences` 表（`social_enabled`、`tasks_enabled`、`muted_types` JSON 数组）。
   - `GET/PUT /v1/me/notification-preferences` 读取与更新；`createNotification` 在写入前按类别（`task_*` 为任务类，其余为社交类）与静音类型列表过滤，被过滤时既不写库也不推送 `notifications.updated`。
   - 站内通知保持启用；桌面/邮件/推送在 DTO 中显式返回 `false`，UI 标注“未开放”，不伪造其他渠道已接入。

2. **安全日志查询与导出**
   - 新增 `GET /v1/audit-events` 与 `GET /v1/audit-events/export?format=csv`（`routes/audit.ts`）。
   - 仅返回 `actor_user_id = 当前用户` 或 `subject_user_id = 当前用户` 的事件，不暴露其他用户的 ID；DTO 用 `role: actor | subject` 区分本人操作与影响本人的事件。
   - 支持 `action` / `decision` / `resourceType` 筛选与 `before` 游标分页（上限 100）；`before` 游标必须属于当前用户可见事件，否则返回 400，避免探测他人事件 ID。
   - CSV 导出最多 1000 条，带 UTF-8 BOM、`Content-Disposition: attachment`、`Cache-Control: private, no-store`；对公式前缀字符做转义，降低 CSV 注入风险。

3. **任务重试新 attempt**
   - `tasks` 新增可空列 `retry_of_task_id` 并建立索引。
   - `POST /v1/tasks/:taskId/retry` 仅任务发起人可调用；仅 `failed` / `cancelled` / `expired` 终态可重试，否则 409 `TASK_NOT_RETRYABLE`。
   - 重试不会修改原任务；在单个事务中创建新的 `task_request` 消息、`Task`（`attemptNumber + 1`、`retryOfTaskId` 指向原任务）、新的审批记录与 `requested` + `retry` 事件，重新进入 `awaiting_approval` 并通知所有者审批。
   - 重试前重新校验好友关系、拉黑状态、Agent 归属与 `task_request` 分享授权，任一失效即拒绝并写审计；`clientMessageId` 幂等返回原重试任务。
   - 不实现“同一任务内静默重复执行”，符合 `docs/09` 第 6 节。

4. **任务产物 Artifact**
   - 新增 `task_artifacts` 表；任务创建/查询返回 `artifacts: TaskArtifactDTO[]`。
   - Gateway 使用**设备凭证**通过 HTTP `POST /v1/tasks/:taskId/artifacts`（Bearer device token，8MB 路由 bodyLimit，单文件 ≤5MB，MIME 白名单与附件一致）上传产物；仅 `queued` / `processing` 任务可写入，`awaiting_approval` 返回 409 `APPROVAL_REQUIRED`，终态返回 409。
   - 每个任务最多 10 个产物；写入 `task_events(type=artifact)` 与审计 `task.artifact`（含设备 ID、文件名、大小），并推送 `task.updated`。
   - `GET /v1/tasks/:taskId/artifacts/:artifactId` 仅任务双方可下载，且校验当前好友关系与拉黑状态；响应头与附件下载一致（`nosniff`、强制下载、`private, no-store`）。
   - Gateway 任务命令输出协议扩展：stdout 为 JSON 对象且包含 `result` 和/或 `artifacts` 时视为结构化输出；`artifacts[].path` 相对 `taskCwd/cwd` 解析并限制在工作目录内，越界、非法类型、缺失或超限均以 `TASK_ARTIFACT_INVALID` 失败，上传失败以 `TASK_ARTIFACT_UPLOAD_FAILED` 失败，不伪造完成。

5. **多附件消息、分片上传与存储抽象**
   - `attachments.message_id` 唯一索引改为普通索引，一条消息最多 5 个附件；`POST /v1/conversations/:id/messages` 支持 `attachmentIds: string[]`，保留单 `attachmentId` 兼容；`MessageDTO` 新增 `attachments?: AttachmentDTO[]`，旧 `attachment` 字段保留为首个附件。
   - 发送时事务内逐个 `updateMany where messageId: null` 抢占绑定，重复/已绑定/非本人附件一律拒绝；附件消息仍仅可发给好友本人。
   - 分片上传：`POST /v1/attachments/uploads` 创建会话（固定 1MB 分片，最大 20MB，1 小时有效）→ `PUT /v1/attachments/uploads/:id/chunks/:index` 逐片上传 Base64（每片解码后大小必须精确匹配，≤2MB bodyLimit）→ `POST /v1/attachments/uploads/:id/complete` 合并并生成附件（幂等，缺失/大小不一致返回 400 `UPLOAD_INCOMPLETE`）；`DELETE` 可取消。分片与产物均只支持上传者本人操作，过期会话惰性清理。
   - 新增 `services/storage.ts` 本地私有存储抽象（`saveObject` / `readObject` / `deleteObject` + 分片临时目录），键为随机 UUID；单文件上传与分片合并共用同一出口，便于未来替换为 S3/OSS 适配器。当前仍为本地磁盘驱动，不宣称已接入对象存储。
   - Web 端多选文件，≤5MB 走单次上传，5–20MB 自动分片并显示进度；附件以卡片列表展示（兼容单附件历史消息）。

## 数据与兼容性

- 迁移目录：`apps/api/prisma/migrations/000_v2/migration.sql`（目录名排序在所有既有迁移之后；`db:init` 脚本改为通用识别并跳过已存在的 `ALTER TABLE ... ADD COLUMN`，可重复执行）。
- 全部为新增表/可空列/新可选字段，旧数据与既有接口保持兼容；单附件消息历史数据仍通过 `attachment` 与 `attachments[0]` 返回。
- 自动化测试新增 `tests/attachments-multi.test.ts`、`tests/task-extensions.test.ts`，并在 `tests/features.test.ts` 增加通知偏好与安全日志用例。

## 明确未实现（保持记录，不冒充已完成）

- **多级/条件审批**：当前 `tasks 0:1 approvals`，尚无已定义的审批角色/审批链规则（谁作为二级审批人、哪些工具范围触发升级审批均属未决产品决策），未自行假定。
- **Provider OAuth 登录身份**：需要各 Provider 官方应用资格与授权 scope，属于外部阻塞；不实现通用 OAuth 伪装接入。
- **群聊、E2EE、Tauri 桌面壳、移动端**：PRD 明确不在当前 MVP 范围或为 Phase 3+；当前环境无 Rust 工具链与桌面端工程，未创建不可验证的壳工程。
- **生产 PostgreSQL/Redis/对象存储部署**：当前环境无 Docker/外部服务，未添加未经验证的部署配置；存储抽象已为对象存储替换预留接口。
- **通知的桌面/邮件/推送渠道与病毒扫描**：仅返回“未开放”状态，未接入。

## 影响

- 任务、消息、附件、通知、审计路由的输入校验更严格；所有新接口均要求登录或设备凭证。
- 任务失败/取消/过期后可安全重试，但不会自动重复执行有副作用命令（必须重新审批）。
- 新增定时/惰性清理范围仅限过期分片上传会话，不删除已完成的附件或产物。

## 回滚

- 回滚代码时可保留 `000_v2` 新增表/列；`attachment_uploads`、`task_artifacts`、`notification_preferences` 与 `tasks.retry_of_task_id` 不被旧代码读取即无影响。注意 `attachments_message_id_key` 唯一索引被移除，回滚若需恢复唯一约束须先确认不存在多附件消息。
