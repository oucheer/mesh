# ADR-011：多级/条件审批、S3 兼容对象存储与 OAuth 登录身份

日期：2026-12-31
状态：已采纳（本地单进程形态）

## 背景

上一阶段（ADR-009 / ADR-010）交付后保留的下一阶段建议包括：多级/条件审批（缺少已定义的审批链规则）、生产化存储与部署、Provider OAuth 登录身份。本决策记录本轮对其中可在本地验证部分的实现口径与仍保留的边界。

## 1. 多级/条件审批

### 决策

- **策略主体**：由 Agent 所有者配置，存于 `agents.approval_policy`（JSON），默认 `{"mode":"owner_only","tools":[]}`：
  - `owner_only`：仅 Agent 所有者单级审批（与历史行为一致）；
  - `two_person`：高风险任务需**发起人先确认目标与范围，再由所有者批准**；`tools` 为空表示全部任务升级，非空时仅当任务 `scope.tools` 与 `tools` 有交集才升级。
- **审批链存储**：新增 `task_approval_steps`（`task_id` + `step` 唯一，记录 `approver_user_id`、`approver_role`、`decision`、`decision_note`、`expires_at`）。历史 `task_approvals` 继续保留并同步所有者步骤，保证旧任务与旧字段 `task.approval` 兼容。
- **状态机**：任务仍以 `awaiting_approval` 等待所有步骤。任一时刻只有第一个未决步骤可由其 `approver_user_id` 审批：
  - 非审批链成员的参与者调用审批返回 404（保持原有 owner_only 下发起人自审 404 的语义）；
  - 审批链成员但轮次未到返回 409 `APPROVAL_STEP_PENDING`；自己的步骤已决策返回 409 `TASK_NOT_PENDING`；
  - 任一步 `deny` → 任务立即 `rejected`（终态）；发起人拒绝会额外通知所有者；
  - 全部步骤 `approve` → 任务才进入 `queued` 并投递 Gateway。未审批完成前 Gateway 上报 `processing` 仍被拒绝并写 `task.update deny` 审计。
- **通知与事件**：每一步决策写 `approval_step` 任务事件与 `task.approval_step` 审计；通知只发给当前待决步骤审批人：所有者收到 `task_approval_requested`，发起人确认步骤收到新增的 `task_confirmation_requested`。任务重试按当前策略重新生成完整步骤。
- **过期与撤销**：任一步骤的 `expires_at` 到期均触发惰性过期；取消、撤销分享、删除好友/Agent、撤销设备仍会取消活动任务。

### 理由与边界

- 在只有两名参与者（发起人 + Agent 所有者）的直接会话模型里，双人确认是无需引入团队/管理员角色即可定义的高风险控制；由发起人确认目标再交所有者批准，避免所有者单独被诱导批准被篡改或误发的任务。
- 策略由 Agent 所有者控制并可按工具条件触发，不改变“普通消息不触发执行”的原则。Web 任务中心新增“待我审批”视图，确保发起人能看到待确认任务。
- 仍未定义更复杂的企业审批链（多管理员、会签、按金额/路径规则升级），本决策不臆造这些角色。

## 2. S3 兼容对象存储驱动与就绪检查

### 决策

- `services/storage.ts` 在原有 `saveObject / readObject / deleteObject` 接口下新增驱动选择：`MESH_STORAGE_DRIVER=local|s3`。
  - `local`（默认）：沿用 `MESH_STORAGE_DIR`；
  - `s3`：读取 `MESH_S3_ENDPOINT / REGION / BUCKET / ACCESS_KEY_ID / SECRET_ACCESS_KEY`（可选 `SESSION_TOKEN`、`FORCE_PATH_STYLE`），自行实现 AWS SigV4（`AWS4-HMAC-SHA256`，签名 `host`、`x-amz-content-sha256`、`x-amz-date`，支持 path-style 与 virtual-hosted 地址）并通过 Node 内置 `fetch` 发起 PUT/GET/DELETE；不引入新依赖。删除不存在的对象按幂等处理。
  - S3 配置不完整时直接抛错，绝不静默回退到本地磁盘。
- 分片上传的临时分片仍落在本地上传目录，合并完成后整体写入当前存储驱动。
- 新增 `GET /v1/health/ready`：校验数据库 `SELECT 1` 与存储驱动（local 检查目录可写、s3 检查配置完整）；任一失败返回 503，供部署探针使用。`/v1/health` 保持原样。

### 验证与边界

- 测试启动本地 mock S3 HTTP 服务，用**独立实现**的服务端 SigV4 校验请求签名与载荷摘要，覆盖 PUT/GET/DELETE、删除幂等、配置缺失与就绪检查 503/200。
- 未接入真实云厂商账号联调，也未实现分片直传对象存储、预签名 URL、服务端加密/KMS、跨区域复制等功能。
- 生产 PostgreSQL/Redis/独立实时网关仍受当前环境（无 Docker/外部服务）限制未改动，继续记录于 ADR-007。

## 3. Provider OAuth 登录身份

### 决策

- 新增可配置 Provider 注册表：环境变量 `MESH_OAUTH_PROVIDERS`（JSON 数组），每个 Provider 需明确提供 `id / displayName / authorizationUrl / tokenUrl / userInfoUrl / clientId / clientSecret`（可选 `redirectUri / scopes / subjectField / nameField / usePkce / tokenAuth`）。未配置、JSON 非法或条目缺字段时该 Provider 被忽略；`GET /v1/auth/providers` 返回空列表，`POST /v1/oauth/:provider/start` 返回 404 `OAUTH_NOT_CONFIGURED`。
- 仅实现“可配置的 OAuth 2.0 授权码 + PKCE 身份确认”通用流程，**不内置任何厂商凭证**，也不把 Provider token 用于 Agent 调用或持久化：
  1. `POST /v1/oauth/:provider/start`（`intent: "bind" | "login"`）：生成随机 `state` 与 PKCE `code_verifier`，仅保存 `state` 的 SHA-256 摘要、10 分钟过期、一次性；`bind` 必须已登录并绑定到当前用户，`login` 仅对已绑定身份可用。
  2. `GET /v1/oauth/:provider/callback`：校验并原子消费 `state`；用授权码与 `code_verifier` 在服务端换取 `access_token`；调用 `userInfoUrl` 取 subject/name 后**立即丢弃 token**。
     - `bind` 冲突（subject 已绑定其他用户）→ `oauth_error=identity_conflict`，防止账号合并/劫持；
     - `login` 未绑定 → `oauth_error=identity_not_bound`；成功 → 生成 2 分钟一次性 `oauth_login_code` 放入 URL fragment `#oauth_code=...`（不进服务器日志/Referer）。
  3. `POST /v1/auth/oauth/exchange`：一次性读取并消费 `oauth_login_code`，签发与密码登录相同的 MESH 会话（`sessions` + JWT）。
  4. `GET /v1/me/identities`、`DELETE /v1/me/identities/:identityId`：查看/解绑自己的登录身份；跨用户 404。账号注销时同步删除 `auth_identities`、`oauth_states`、`oauth_login_codes`。
- 新增表 `oauth_states`、`oauth_login_codes`（仅存摘要）与迁移 `000_v3`；`auth_identities` 复用既有模型。
- Web：登录页仅展示已配置 Provider 的可点击入口（未配置时保留“待官方资格核验”占位且不可点击）；App 启动时处理 `#oauth_code` 换取会话与 `oauth_error` 提示；设置页提供身份列表、绑定与解绑。

### 理由与边界

- 在未持有任何真实厂商官方应用资格的情况下，交付**代码路径完整且默认关闭**的通用 OAuth 身份能力：部署方配置后即可用，未配置时明确“未配置/不可用”，不伪造第三方登录成功。
- 仅做登录身份确认，不请求/存储可用于 API 调用的 Provider token，降低 token 泄露与合规风险；因此“通过 OAuth 调用 Provider API”不在本决策范围。
- 自动化测试使用本地 mock OAuth 服务器端到端验证：授权码重定向、PKCE S256 校验、token 交换、用户资料读取、绑定/冲突、登录/一次性交换/重放拒绝、state 重放与伪造、解绑、非法配置忽略与回调地址回退。

## 影响

- 新增 API：`POST /v1/oauth/:provider/start`、`GET /v1/oauth/:provider/callback`、`POST /v1/auth/oauth/exchange`、`GET /v1/auth/providers`、`GET /v1/me/identities`、`DELETE /v1/me/identities/:identityId`、`GET /v1/health/ready`；扩展 `POST /v1/tasks/:id/approval` 支持审批链；`POST/PATCH /v1/agents` 支持 `approvalPolicy`。
- 契约：`TaskApprovalDTO` 新增 `step/approverUserId/approverRole`，`TaskDTO` 新增 `approvals`，`AgentSummary` 新增 `approvalPolicy`，新增 `OAuth*` DTO 与错误码 `APPROVAL_STEP_PENDING / OAUTH_* / IDENTITY_NOT_FOUND`，通知类型新增 `task_confirmation_requested`。
- 迁移：`apps/api/prisma/migrations/000_v3/migration.sql`；`db:init` 继续可重复执行。

## 仍未实现 / 外部阻塞

- 真实 Provider OAuth 需官方资格与部署方凭证；未提供。
- 企业级多级审批链（多审批人/会签/条件规则引擎）未定义，未实现。
- 群聊、E2EE、Tauri 桌面壳、移动端。
- 生产 PostgreSQL/Redis/独立实时网关与真实云对象存储联调；通知桌面/邮件/推送渠道；病毒/内容扫描。
