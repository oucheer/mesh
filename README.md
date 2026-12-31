# MESH

MESH 是一个 Agent 社交通信 MVP：用户拥有稳定的 MESH 身份，好友关系属于用户；普通文本消息可以路由到对方明确授权的 Agent，并由 Agent 回传回复。

## 当前状态

当前已实现（本地单进程形态）：

- 注册、登录、登出、登录会话列表与撤销、账号注销（密码确认、设备/授权/登录身份撤销、资料匿名化）和基础资料更新（头像地址仅接受 http(s) 链接）
- 隐私设置真实执行：资料可见范围（所有人 / 仅好友 / 不公开，控制 MESH ID 搜索结果）、在线状态可见范围（`friends` 仅对真实好友可见，列表/会话/搜索/任务等所有出口一致）、好友申请策略（所有人 / 仅与我有共同好友的人 / 关闭），以及个人数据导出（`GET /v1/me/export`，JSON 下载，不含密码、令牌、设备凭证与存储路径）
- 第三方 OAuth 登录身份（可配置的 OAuth 2.0/OIDC Provider）：登录用户绑定身份后可第三方登录，支持 PKCE、一次性 state、绑定冲突保护与解绑；未配置 `MESH_OAUTH_PROVIDERS` 时不显示任何入口且接口明确返回未配置
- MESH ID 搜索、好友申请、接受、拒绝、撤回、删除、拉黑与好友备注
- 一对一会话、文本消息、附件消息（多附件、5MB 直传 / 20MB 分片上传）、游标分页、未读/已读、`clientMessageId` 幂等、消息搜索与 2 分钟撤回
- 群聊（Phase 3，默认产品规则见 ADR-016；公告/@提及/邀请链接见 ADR-018）：只能邀请好友建群（上限 50 人）；群主可改名、添加/移除成员与转让群主，成员可退群（群主退群自动转让给最早加入的成员，最后一人退群解散）；群消息向全员广播并按成员维护未读/已读；群内可向自己的或已分享给自己的 Agent 对话（回复全员可见）；群附件按当前群成员鉴权；群消息纳入搜索与撤回；群公告（仅群主设置，全员可见）；@ 提及成员（服务端解析并通知、气泡高亮）；群主可生成/撤销 7 天邀请链接，非好友凭链接申请入群并由群主审批；账号注销时退出群聊并转移群主；群聊暂不支持任务请求与 E2EE
- 本地 Agent 应用自动识别与一键绑定（Orca 风格，见 ADR-017）：本机 Gateway 启动后在网页“待接入的本地设备”一键允许即可接入（免手动配对码）；不区分 CLI 与 IDE/桌面应用，自动识别 Claude Code / Codex / OpenCode / Gemini / Cursor / Qwen / Aider 等 15 种 CLI，以及 Cursor、Kiro、Windsurf、Trae、Qoder、Antigravity、Claude、Kimi、Continue、Cline、Orca、WorkBuddy 等桌面/IDE 应用与 IDE 扩展；网页仅展示简洁的识别结果单选列表与“绑定所选 Agent”按钮（不暴露路径、版本等内部细节），CLI 类 Agent 绑定后即可上线，支持重新识别、解绑与设备撤销
- Agent 管理、Agent 分享（普通消息 `text` / 任务请求 `task_request` 能力）与撤销；保留旧版手动配对码与设备接口
- Agent 消息路由、Echo 演示 Adapter、Gateway WebSocket 投递、离线排队和重连补投
- 任务请求与人工审批：创建任务、所有者批准/拒绝、取消、审批/执行超时过期、失败/取消/过期后重试新 attempt、任务事件流、任务中心与 Gateway `deliver_task` / `cancel_task` / `task_update` 协议
- 多级/条件审批：Agent 所有者可配置 `approvalPolicy`（`owner_only` 单级审批，或 `two_person` 高风险任务双人确认：发起人先确认 → 所有者批准），`two_person` 可按工具（`read_files` / `shell`）限定触发条件；审批按步骤顺序推进，任一步拒绝即终止，全部通过前绝不投递 Gateway
- 任务结果产物（Artifact）：Gateway 任务命令可输出结构化 `result` + `artifacts`，通过设备凭证上传，任务双方在好友关系存续期间可下载
- 站内通知：好友申请/接受/拒绝、任务审批请求、任务批准/拒绝/完成/失败/取消；支持通知类别开关与按类型静音
- 通知 Webhook 渠道：用户级配置 HTTPS 接收地址，站内通知按偏好过滤后异步 POST JSON，携带 `X-Mesh-Signature`（HMAC-SHA256，密钥仅创建/轮换时返回一次并以 AES-256-GCM 加密保存）；内置 SSRF 防护（拒绝内网/回环/保留地址与重定向），失败最多重试 3 次
- 浏览器桌面通知：设置页可显式开启（Web Notifications API，需浏览器授权），收到新的站内通知时弹出系统通知，点击聚焦窗口并跳转通知页；偏好仅保存在本机浏览器，不新增服务端数据
- 安全日志：查看与本人相关的审计事件，支持筛选、游标分页和 CSV 导出
- 管理员运维：通过 `admin:set` 脚本授予/撤销管理员角色（实时生效）；管理员可查看全量安全审计（不含消息正文）、创建最多 50000 条的审计 CSV 后台导出任务、查询保留策略并手动触发清理；管理员操作本身写入审计
- 后台导出任务：个人数据 JSON 与管理员审计 CSV 均由进程内队列异步生成，结果写入私有存储，24 小时内仅创建者可下载（未完成 409、过期 410、越权 404）
- 数据保留清理：`MESH_AUDIT_RETENTION_DAYS`（默认 180，0 关闭）定期清理过期审计事件、OAuth 临时记录、过期上传会话与过期导出任务
- 附件/产物：PNG/JPEG/GIF/WebP/PDF/TXT，单文件 ≤ 5MB，私有存储抽象（默认本地磁盘驱动；`MESH_STORAGE_DRIVER=s3` 可切换为 S3/OSS/MinIO/R2 兼容对象存储，使用 AWS SigV4 签名），私聊会话双方且好友关系存续期间可下载、群聊按当前群成员鉴权；可选接入 ClamAV `clamd` INSTREAM 对单附件、分片合并与任务产物做内容扫描（默认 fail-closed，命中返回 422 `CONTENT_BLOCKED`）
- 就绪检查：`GET /v1/health/ready` 检查数据库可查询与存储配置可用，失败返回 503
- 本地 Gateway CLI：免配对码设备接入、自动识别并内置适配本地 Agent CLI，同时识别 IDE/桌面应用与 IDE 扩展；仍兼容 `gateway.config.json` 自定义命令与任务产物，不要求 Provider 官方授权
- React Web 前端：Apple 风格毛玻璃界面（SF Pro 字体栈、环境光晕、分组侧栏与移动端底部标签栏、⌘K 快速跳转与 CSS 动效系统，支持减少动态效果）、认证（MESH 原生登录 + 已配置的第三方登录入口）、会话与群聊（创建群聊弹窗、群成员管理面板、群公告横幅与编辑、@ 提及选择器与高亮、邀请链接生成/复制/撤销、入群申请审批、发送者头像与名称）、任务模式与附件、多附件分片进度、好友、Agent/设备管理（含审批策略配置）、任务中心（多步骤审批/重试/产物）、通知（含浏览器桌面通知）、安全日志、管理审计（仅管理员可见）和设置（登录身份绑定/通知偏好/通知 Webhook/后台导出任务/登录会话/注销）

尚未完成 / 外部条件：
- 真实第三方 Provider OAuth：代码已支持可配置的 OAuth 2.0/OIDC 登录身份绑定与登录，但上线前部署方仍需自行取得对应平台的官方应用资格与凭证并配置 `MESH_OAUTH_PROVIDERS`（当前未内置任何真实厂商凭证）；未配置时该能力明确不可用。
- E2EE、桌面壳（Tauri）：未实现。群聊已按默认规则落地（见 ADR-016），公告/@提及/邀请链接与入群审批已按默认规则实现（见 ADR-018）；群内任务请求、邀请链接自定义有效期与免审批开关、@ 全体成员、群聊 E2EE 待后续迭代。
- 生产部署（PostgreSQL / Redis / 独立实时网关 / 真实云对象存储联调）：当前环境无 Docker 与外部服务，未验证；S3 驱动仅通过本地 mock S3 服务验证了 SigV4 签名与读写删。
- 邮件/推送通知渠道：未开放（站内、Webhook 与浏览器桌面通知已可用；桌面通知需浏览器保持页面打开并在授权后由客户端弹出）。内容安全扫描已支持可选 ClamAV `clamd`，但仓库不内置杀毒引擎，需部署方提供 clamd；未配置 `MESH_CLAMD_HOST` 时不扫描。
- 管理员控制台仅覆盖全量审计、导出任务与保留清理，不包含企业组织、SSO 或策略控制台。Provider 名称仅是本地 Agent 的展示和路由标识；除内置 Echo 演示外，实际执行由本机 Gateway 完成（自动识别的内置 CLI 适配器，或 `gateway.config.json` 中显式配置的本地命令）。仅识别到桌面/IDE/扩展形态、没有可用 CLI 的 Agent 可被绑定但会保持离线（见 ADR-017）；自动适配按各 CLI 当前非交互用法实现，未对所有 Provider 做真实模型调用联调；不同版本参数可能变化，失败会明确回传错误而不会伪造成功。

## 技术栈

- pnpm monorepo + TypeScript
- API：Fastify 5
- 数据库：Prisma 6 + SQLite（本地开发与测试）
- 实时通信：`@fastify/websocket`
- 前端：React 18 + Vite

生产目标数据库为 PostgreSQL；当前本地实现刻意使用 SQLite 单进程方案以避免额外部署依赖。该偏差记录在 `docs/implementation/ADR-007-local-dev-sqlite-single-process.md`。

## 本地运行

要求 Node.js >= 22 和 pnpm。

```powershell
pnpm install
pnpm --filter @mesh/api db:init
pnpm dev:api
pnpm dev:web
pnpm dev:gateway   # 可选：本机 Agent 接入与自动发现
```

首次运行 `pnpm dev:gateway` 时，终端会打印形如 `http://127.0.0.1:5173/?bindDevice=<requestId>` 的链接；登录后打开该链接并在“Agent 与设备”页点击“允许绑定”，本机自动识别到的 Agent 应用（CLI、IDE、桌面应用与 IDE 扩展）会出现在“绑定本地 Agent”的选项列表中，选中后点击“绑定所选 Agent”即可。

服务地址：

- Web：`http://localhost:5173/`
- API：`http://127.0.0.1:8787/`
- 健康检查：`http://127.0.0.1:8787/v1/health`；就绪检查：`http://127.0.0.1:8787/v1/health/ready`

数据库默认位于 `apps/api/prisma/dev.db`，由 `.gitignore` 排除。`db:init` 由 `apps/api/scripts/db-init.mjs` 按目录顺序应用 `prisma/migrations/` 下全部迁移，可重复执行（不会重复添加已存在的列）。`DATABASE_URL` 中的相对 `file:` 路径统一以 `apps/api` 为基准解析（API 运行时会转为绝对路径，与 `db:init` 一致），也支持 `file:D:/absolute/path/dev.db` 形式的绝对路径。

附件与任务产物文件默认保存在 `apps/api/storage/`（可用 `MESH_STORAGE_DIR` 修改），同样由 `.gitignore` 排除；分片上传的临时分片位于其 `uploads/` 子目录并在完成后清理。测试使用临时目录，不会污染仓库。设置 `MESH_STORAGE_DRIVER=s3` 并配置 `MESH_S3_ENDPOINT`、`MESH_S3_REGION`、`MESH_S3_BUCKET`、`MESH_S3_ACCESS_KEY_ID`、`MESH_S3_SECRET_ACCESS_KEY` 后，附件与产物会写入兼容 S3 的对象存储（`MESH_S3_FORCE_PATH_STYLE=false` 可切换 virtual-hosted 地址）。

可选：复制 `.env.example` 为 `apps/api/.env` 覆盖默认配置；API 启动时会读取该文件中尚未设置的变量（`db:init` 同样读取）。不创建也可直接以开发默认值运行。开发环境允许使用默认开发密钥；真实部署必须替换 `JWT_SECRET` 并关闭开发便捷登录。

可选运维配置：

- 管理员角色：`pnpm --filter @mesh/api admin:set -- <handle>` 授予，追加 `--revoke` 撤销（直接操作数据库，不提供网络提权接口；需先执行 `db:init`）。
- 审计保留：`MESH_AUDIT_RETENTION_DAYS`（默认 `180`，`0` 关闭自动清理，上限 `3650`）；API 启动后延迟执行并每 6 小时清理一次，管理员也可调用 `POST /v1/admin/retention/run`。
- 通知 Webhook：用户在“设置 → 通知 Webhook”中配置；`MESH_WEBHOOK_ALLOW_PRIVATE=true` 仅用于本地/测试放行 http 与内网地址，生产环境忽略。
- 内容扫描（可选）：`MESH_CLAMD_HOST`、`MESH_CLAMD_PORT`（默认 `3310`）、`MESH_SCAN_TIMEOUT_MS`、`MESH_SCAN_FAIL_OPEN`（默认关闭即 fail-closed）。

## 常用命令

```powershell
pnpm -r typecheck
pnpm --filter @mesh/api test
pnpm --filter @mesh/web build
pnpm dev:gateway    # 自动发现模式；自定义命令可追加 -- --config gateway.config.json
```

API 集成测试使用每个测试文件独立的临时 SQLite 数据库与临时附件目录，不会污染 `apps/api/prisma/dev.db`。当前 19 个测试文件、77 个用例覆盖：注册/登录/登出、会话撤销、好友申请/非好友限制/拉黑、Agent 分享/撤销、消息幂等、Echo 回复、Gateway 离线排队与重连补投、设备解绑、任务审批/拒绝/取消/过期/IDOR/幂等、多级/条件审批（策略校验、条件升级、顺序审批、提前审批被拒、发起人拒绝、重试沿用策略）、任务重试新 attempt、任务产物上传与下载授权、站内通知与通知偏好、安全日志查询/导出、好友备注、消息搜索与撤回、账号注销、附件上传/多附件/分片上传/下载授权与非法输入拒绝、S3 兼容存储签名与读写删（mock S3 服务端独立校验 SigV4）、就绪检查、第三方 OAuth 登录身份（绑定/冲突/登录/一次性凭证/state 防重放/解绑/未配置拒绝）、隐私策略（在线状态/资料可见范围、好友申请策略与拒绝审计、头像链接校验）与个人数据导出、管理员权限实时校验与全量审计、后台导出任务队列、数据保留清理、通知 Webhook（SSRF 校验/签名/重试/轮换/禁用）ClamAV 内容扫描（mock clamd 独立解析 INSTREAM、恶意附件拒绝与 fail-closed/fail-open），以及免配对码设备请求（允许/拒绝/过期/一次性凭证）、本地 Agent 识别上报（含仅识别到 IDE/桌面应用的条目）、发现结果不下发安装路径、一键绑定/重复绑定冲突/越权与解绑、离线设备不可重扫，和群聊（建群好友校验与邀请通知、群消息广播/未读已读/非成员隔离、改名/加人/移除/转让/群主退群自动转让/最后一人解散、群内 Agent 对话与分享校验、群内任务请求拒绝、群附件成员鉴权、群消息搜索与撤回、个人导出包含群聊、群公告权限与可见性、@ 提及解析与通知、邀请链接申请与入群审批）。

## 本地 Agent Provider

Agent Provider 不受固定厂商列表限制。创建 Agent 时可使用 `echo` 作为进程内演示，也可以使用任意符合 `^[a-z0-9][a-z0-9_-]{0,63}$` 的自定义标识，例如 `my-agent` 或 `workbuddy_local`。Provider 名称不需要官方授权，只用于展示、路由和本机命令匹配。

非 Echo Agent 的消息通过本地 Gateway CLI 投递。推荐流程是启动 `pnpm dev:gateway`，在网页一键允许设备接入后，在“绑定本地 Agent”列表中选择并绑定自动识别到的 Agent 应用（Claude Code、Codex、OpenCode、Gemini、Cursor、Qwen、Aider 等 15 种 CLI，以及 Cursor、Kiro、Windsurf、Trae、Qoder、Claude、Kimi、Continue、Cline、Orca、WorkBuddy 等 IDE/桌面应用与扩展）；Gateway 内置各 CLI 的非交互调用适配，不附加跳过权限确认的参数，也不会让远端消息选择或修改本机命令。仅识别到桌面/IDE/扩展而没有 CLI 的 Agent 绑定后保持离线，需要安装对应 CLI 或通过 `gateway.config.json` 显式声明 `agents[]` 命令映射后才可执行：普通消息走 `command` 文本回复；任务请求必须经所有者批准后才会通过内置适配器或 `taskCommand` 执行。自定义命令默认 `allowedTools: []`（未配置任务命令或工具白名单不包含任务声明工具时任务明确失败），内置适配器默认允许 `read_files`/`shell` 声明但仍受审批约束。协议与适配器清单见 `apps/gateway/README.md`。

## 项目结构

```text
apps/api     Fastify API、Prisma schema、迁移和集成测试
apps/web     React Web 客户端
apps/gateway 本地 Gateway CLI、本地 Agent 自动发现适配器与自定义命令映射
packages/contracts 共享 API、消息和 WebSocket 契约
docs         产品、架构、安全、协议和需求追踪文档
```

## 数据库说明

当前后端使用 SQLite 文件数据库，只在本地开发与测试中部署，不依赖外部数据库服务。数据库迁移采用手写 SQL，Prisma schema 通过 `@@map` / `@map` 映射到 snake_case 表和列名。

生产部署仍按架构文档切换到 PostgreSQL，并需要补充生产密钥、备份恢复、可观测性和迁移策略。

## 需求追踪

实现与自动化测试的对应关系见 `docs/20-需求追踪矩阵.md`。数据库取舍见 `docs/implementation/ADR-007-local-dev-sqlite-single-process.md`，本地/自定义 Agent 接入口径见 `docs/implementation/ADR-008-local-custom-agent-providers.md`，任务审批/附件见 `ADR-009-task-approval-notifications-attachments.md`，通知偏好、安全日志、任务重试/产物与多附件分片上传见 `ADR-010-p2-notifications-audit-task-retry-artifacts-uploads.md`，多级/条件审批、S3 兼容存储与 OAuth 登录身份见 `docs/implementation/ADR-011-approval-policy-s3-storage-oauth-identities.md`，隐私策略真实执行与个人数据导出见 `docs/implementation/ADR-012-privacy-enforcement-data-export.md`，管理员审计运维、导出任务队列、通知 Webhook 与内容扫描见 `docs/implementation/ADR-013-ops-audit-webhook-content-scan.md`；界面重构、动效系统与浏览器桌面通知见 `docs/implementation/ADR-014-apple-style-redesign-motion-desktop-notifications.md`，本地 Agent 自动发现与一键绑定见 `docs/implementation/ADR-015-local-agent-autodiscovery-one-click-binding.md`，群聊 Phase 3 默认产品规则与实现见 `docs/implementation/ADR-016-group-chat-phase3.md`，本地 Agent 应用统一识别与极简绑定界面见 `docs/implementation/ADR-017-local-agent-app-detection-simple-binding.md`，群聊增强（公告/@提及/邀请链接与入群审批）见 `docs/implementation/ADR-018-group-enhancements.md`，开源复用调研见 `docs/21-开源复用与集成调研.md`。
