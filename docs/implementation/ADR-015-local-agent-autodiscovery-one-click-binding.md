# ADR-015：本地 Agent 自动发现与一键绑定（免配对码接入）

- 状态：已实施
- 日期：2026-12-31
- 相关：ADR-008（本地/自定义 Agent）、ADR-009（任务审批）、`apps/gateway`、`routes/devices.ts`、`routes/realtime.ts`、`AgentsPage.tsx`

## 背景

原流程绑定本地 Agent 需要四步：网页手动填写 Agent 名称/provider/设备 → 生成配对码 → 在终端启动 Gateway 并手动输入配对码 → 在 `gateway.config.json` 中手写 `agentId` 与命令。用户反馈“为什么需要这么复杂，应该像 Orca 一样识别到本地的 Agent，然后进行绑定”。

调研 Orca（onOrca.dev / GitHub `axtrur/orca` 文档）的做法后确认其核心体验是：本地应用扫描本机 PATH 上已安装的 Agent CLI（Claude Code、Codex、Gemini、OpenCode、Cursor 等），在设置页列出“已安装/未安装”，点击连接即可。该思路与 MESH 的设备凭证安全模型并不冲突，复杂度主要来自“网页不知道该连哪台机器 / 哪台机器上有哪些 Agent”，应由本机 Gateway 主动上报并由登录用户确认。

## 决策

### 1. 设备免配对码接入（Device Request Flow）

- Gateway 首次启动且无本地凭证时调用 `POST /v1/devices/requests`（无需登录），携带设备名、平台、版本，获得 `requestId`、一次性 `pollToken` 与 10 分钟有效期；API 只保存 `pollToken` 的 SHA-256 摘要。
- Gateway 在终端打印 `http://<web>/?bindDevice=<requestId>` 并每 1.5 秒轮询 `GET /v1/devices/requests/:requestId?token=<pollToken>`。
- 登录用户在网页“Agent 与设备 → 待接入的本地设备”看到请求（或通过 `?bindDevice=` 直达该页），点击“允许绑定”后：
  - API 以条件更新（`status = pending` 且未过期）保证只有一个批准者成功；
  - 创建设备并生成设备凭证，设备凭证以 AES-256-GCM（`services/secret-box.ts`，密钥由 `JWT_SECRET` 按用途派生）暂存于请求记录；
  - 审计 `device.request.approve`（拒绝记 `device.request.deny`）。
- Gateway 下一次轮询取得 `deviceId + deviceToken` 并写入本地 credentials 文件；设备凭证通过条件更新只下发一次（取走后立即清空密文）。
- 原配对码接口（`/v1/devices/pairings*`）保留用于兼容与自动化测试，网页端不再展示手动配对码入口。
- 安全边界：任何本机进程都可以“发起请求”，但只有已登录的网页用户显式点击“允许”才会绑定到其账号；请求按 IP 限流（30 次/小时）；过期/拒绝/已处理的请求无法再次批准；轮询凭证错误返回 404。

### 2. Gateway 自动发现本地 Agent

- `apps/gateway/src/providers.ts` 内置适配表（与 `KNOWN_PROVIDER_METADATA` 对应）：Claude Code（`claude`）、Codex（`codex`）、OpenCode（`opencode`）、Gemini CLI（`gemini`）、Cursor CLI（`cursor-agent`）、Qwen Code（`qwen`）、Aider、GitHub Copilot CLI、Goose、Amp、Droid、Kiro CLI、Crush、Cline、CodeBuddy。
- 扫描范围：`PATH` + 常见安装目录（`~/.local/bin`、`~/.bun/bin`、`~/.cargo/bin`、`~/go/bin`、Volta/asdf/Deno、macOS Homebrew、Windows `%APPDATA%\npm`、`%LOCALAPPDATA%\pnpm`、`WindowsApps`、`PNPM_HOME`）；Windows 按 `PATHEXT` 查找 `.exe/.cmd/.bat`（跳过 `.ps1/.js`）。
- 发现结果通过新的 Gateway 入站事件 `device_discovery` 上报；服务端校验/截断字段后写入 `discovered_agents` 表并广播 `device.updated`。Gateway 在 `ready` 后扫描、每 60 秒重新扫描，也可被服务端 `rescan_agents` 事件触发。
- 版本通过 `--version` 探测（5 秒超时、按路径缓存 10 分钟）；探测失败时版本记为 `null`，不影响“已检测到”的判定。

### 3. 一键绑定与在线状态

- 新接口 `GET /v1/devices/discovered` 返回每台有效设备及其检测到的 Agent、绑定状态；`POST /v1/devices/:deviceId/discovered/:key/bind` 创建绑定到该设备的 Agent（`provider = key`，默认使用发现到的名称，可覆盖 `displayName`）。
- 只允许设备所有者绑定自己的设备（他人 404）；同一设备同一 Provider 不可重复绑定（409 `AGENT_ALREADY_BOUND`）；未检测到的 Provider 返回 404。
- 绑定后服务端通过 WebSocket 向设备发送 `agent_assigned`，Gateway 启用对应适配器并回传 `agent_status: online`；解绑（`DELETE /v1/agents/:id` 或修改 `deviceId`）发送 `agent_unassigned`。Gateway 重连时 `ready` 事件携带该设备已绑定的 `agents: [{ agentId, provider }]` 以恢复在线状态；连接关闭时服务端把所有绑定 Agent 置为离线。
- 发现记录随设备保留，解绑后该 Agent 重新显示为“未绑定”，可再次一键绑定。

### 4. 内置适配器执行与安全

- 普通消息：把消息正文作为提示词调用对应 CLI 的非交互模式；Claude Code 使用 `claude -p`（stdin）、Codex 使用 `codex exec --skip-git-repo-check -`（stdin）；其余按各 CLI 文档的参数方式（如 `opencode run -- <prompt>`、`gemini -p <prompt>`）。
- 任务：审批通过后把目标、允许工具、允许路径、超时拼成自然语言任务提示执行；内置适配器默认声明 `allowedTools: ["read_files","shell"]`，仍受服务端“全部审批通过才投递”约束，且不会替用户附加 `--dangerously-skip-permissions`、`--yolo` 等绕过审批的参数。
- Windows 安全：优先把 npm `.cmd` 包装脚本解析为真实 `.exe` 或 JS 入口后直接 `spawn`；仅当提示词经 stdin 传递（命令行参数全为静态常量）时才回退 `cmd.exe`；提示词需要作为参数而 `.cmd` 无法解析时直接返回 `AGENT_UNSAFE_LAUNCH`，避免不可信消息经 `cmd.exe` 解释造成命令注入。
- 旧的自定义命令配置（`gateway.config.json` 的 `agents[]`，含 `taskCommand` 与产物上传）继续生效，并在 `ready` 时与自动分配的 Agent 合并；远端好友消息仍不能选择或修改本机命令。

## 数据与契约变更

- 迁移 `apps/api/prisma/migrations/000_v6/migration.sql`：新增 `device_requests`、`discovered_agents` 表及唯一/查询索引；`DeviceRequest`、`DiscoveredAgent` Prisma 模型与关系。
- 错误码：新增 `AGENT_ALREADY_BOUND`、`DEVICE_OFFLINE`、`DEVICE_REQUEST_INVALID`。
- 事件：`ClientEvent` 新增 `device.updated`；`GatewayOutboundEvent` 扩展 `agent_assigned` / `agent_unassigned` / `rescan_agents`，`ready` 增加可选 `agents`；`GatewayInboundEvent` 新增 `device_discovery`。
- 契约类型：`DeviceSummary.connected`、`DeviceRequestDTO`、`DeviceRequestCreateResponse`、`DeviceRequestPollResponse`、`DiscoveredAgentReport`、`DiscoveredAgentDTO`、`DiscoveredDeviceDTO`、`DiscoveredAgentsResponse`；`KNOWN_PROVIDER_METADATA` 扩展 15 个自动检测 Provider 及 `autoDetect` / `binaries` 元数据。
- 保留清理：`runRetention` 额外删除早于 24 小时的设备接入请求。

## 涉及文件

- 契约：`packages/contracts/src/index.ts`
- 数据：`apps/api/prisma/schema.prisma`、`migrations/000_v6/migration.sql`
- API：`apps/api/src/routes/devices.ts`、`routes/realtime.ts`、`routes/agents.ts`、`services/realtime.ts`（`sendToDevice`）、`services/secret-box.ts`、`services/retention.ts`
- Gateway：`apps/gateway/src/cli.ts`、`apps/gateway/src/providers.ts`
- Web：`apps/web/src/components/AgentsPage.tsx`、`App.tsx`、`types.ts`、`styles.css`
- 测试：`apps/api/tests/device-discovery.test.ts`
- 文档：`apps/gateway/README.md`、`README.md`、`docs/20-需求追踪矩阵.md`、本 ADR

## 验证

- `pnpm -r typecheck`：4 个 workspace 全部通过。
- `pnpm --filter @mesh/api test`：17 个测试文件、69 个用例全部通过（新增 `device-discovery.test.ts` 的 TC-039、TC-040）。
- `pnpm --filter @mesh/web build`：构建成功。
- 本机实测（Windows，Node 22）：运行 `pnpm dev:gateway` 生成设备请求 → 无头浏览器打开 `/?bindDevice=<id>` 并点击“允许绑定” → Gateway 自动取得凭证并连接 → 自动检测到本机已安装的 **Claude Code（`claude.cmd`）、Codex（`codex.cmd`）、OpenCode（`opencode.cmd`）** → 网页点击“绑定 OpenCode” → Agent 立即显示“已绑定 · 在线”。实测未触发真实模型调用（避免消耗用户订阅；且本机 `claude` 被环境策略拒绝执行、`codex` 缺少 `@openai/codex-win32-x64` 平台包，因此二者版本显示为“版本未知”，但均能被检测与绑定）。

## 已知限制

- 自动执行按各 CLI 当前文档的非交互模式适配，未对所有 Provider 做真实端到端模型调用验证；不同 CLI 版本参数可能变化，失败时会在会话中返回明确的失败原因（`AGENT_EXIT_NONZERO` / `AGENT_UNSAFE_LAUNCH` / `TASK_EXECUTION_NOT_CONFIGURED` 等），不会伪造成功。
- 仅支持单轮非交互调用，不支持流式输出、多轮会话或交互式终端（TUI）。
- 用户在 Windows 上若安装的是无法解析为 exe/JS 的 `.cmd` 且该 Provider 需要把提示词作为参数传入，会拒绝执行并提示改用原生可执行文件或显式配置命令；这是为了避免命令注入的刻意取舍。
- 不管理各 Provider 的账号/订阅凭证；运行使用用户本机 CLI 自身的登录状态。
