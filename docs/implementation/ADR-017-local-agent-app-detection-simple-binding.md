# ADR-017：本地 Agent 应用统一识别与极简绑定界面

- 状态：已实施
- 日期：2026-12-31
- 相关：ADR-008（本地/自定义 Agent）、ADR-015（自动发现与一键绑定）、`apps/gateway/src/providers.ts`、`apps/gateway/src/cli.ts`、`packages/contracts/src/index.ts`、`routes/devices.ts`、`routes/realtime.ts`、`AgentsPage.tsx`、`styles.css`

## 背景

ADR-015 落地后，用户在实际使用中提出两个问题：

1. **识别范围只覆盖了 CLI**：只有安装并暴露在 PATH / 常见 bin 目录中的 Agent CLI 才能被识别，本机以 IDE、桌面应用或 IDE 扩展形态存在的 Agent 应用（如 Trae、Kimi、Continue、Orca 等）完全不会出现。
2. **前端暴露了过多实现细节与历史包袱**：页面同时展示 Provider 标识输入、可执行路径、版本、Gateway 连接细节、“支持自动检测哪些”说明以及“高级：手动创建 Agent”表单；其中 `Provider 标识` 默认预填 `local`、需要用户手动填名称与“暂不绑定设备”等选项，让用户误以为 `local` 是系统自动识别的结果。

## 决策

### 1. 识别对象统一为“Agent 应用”，不再区分 CLI 与 IDE

在 `apps/gateway/src/providers.ts` 增加数据驱动的应用探测目录 `LOCAL_AGENT_APP_PROBES`（与既有 `LOCAL_AGENT_ADAPTERS` 合并为同一条检测管线）：

- 每条记录包含 `key`、`label`、可选的 `appNames`（桌面应用 / IDE 名称）、`extensionIds`（VS Code 系 IDE 扩展 ID 前缀）、`installPaths`（带环境变量模板的已知安装路径）。
- 检测来源：
  - CLI：沿用 PATH 与常见 bin 目录（npm、pnpm、`~/.local/bin`、Homebrew 等）；
  - Windows：开始菜单（当前用户与所有用户）与桌面快捷方式文件名（仅按名称匹配，不解析 `.lnk` 目标）、`%LOCALAPPDATA%\Programs`、`%ProgramFiles%`、`%ProgramFiles(x86)%` 目录名与已知安装路径；
  - macOS：`/Applications`、`~/Applications` 下的 `.app` 包；
  - Linux：`/usr/share/applications`、`~/.local/share/applications` 等目录的 `.desktop` 文件名与 `Name=` 字段、`/opt` 目录及应用目录；
  - VS Code 系 IDE 扩展目录（`.vscode`、`.cursor`、`.windsurf`、`.trae`、`.trae-cn`、`.qoder`、`.kiro` 等 `extensions/`）中的扩展文件夹。
- 目录内置覆盖：既有 15 种 CLI（`claude_code`、`codex`、`opencode`、`gemini`、`cursor`、`qwen`、`aider`、`copilot`、`goose`、`amp`、`droid`、`kiro`、`crush`、`cline`、`codebuddy`），以及 IDE / 桌面应用 / 扩展类条目：`claude_desktop`（Claude）、`workbuddy`、`windsurf`、`trae`、`qoder`、`antigravity`、`zed`、`warp`、`kimi`、`continue`、`roo_code`、`kilo_code`、`orca`。新增应用只需在目录中补一条记录。

### 2. 识别与执行解耦

- `DetectedAgent` 增加内部字段 `source: "cli" | "app"`：通过 CLI 命中为 `cli`，仅通过应用/扩展命中为 `app`。
- Gateway 运行时（`resolveRuntime`）只对 `source === "cli"` 的条目使用内置无头适配器；`gateway.config.json` 中按 `agentId` 显式配置的自定义命令仍优先，不受此限制。
- 仅识别到桌面/IDE/扩展的条目照常上报并可被用户绑定，但不会被错误地当作 CLI 启动；其 Agent 状态保持离线，等待后续提供可执行入口（CLI 或自定义命令）。该判断完全留在 Gateway / 服务端，前端只展示名称与绑定状态。
- 上报协议 `device_discovery` 字段保持不变（`key`、`label`、`commandPath`、`version`）；`command_path` 继续保存在数据库供服务端内部使用。

### 3. 前端极简化

- 删除“高级：手动创建 Agent（自定义命令 / 演示 Echo）”表单及配套状态与校验逻辑；删除 `KNOWN_PROVIDER_METADATA` 在前端的引用、“支持自动检测哪些本地 Agent”说明、安装路径与版本展示。
- “本机检测到的 Agent”改为“绑定本地 Agent”：以设备为单位展示一个简洁的单选选项列表（仅应用名称，已绑定项标记并禁用），底部只有一个“绑定所选 Agent”按钮；每台设备保留“重新识别”和“撤销设备”。
- “我的 Agent”行精简为名称、在线/离线、所属设备与默认接收标识；审批策略与分享仍在下方管理面板中维护。
- 后端 `POST /v1/agents` 保留（脚本、演示 Echo、自动化测试与兼容旧客户端使用），仅从界面移除。

### 4. 契约最小暴露

- `DiscoveredAgentDTO` 移除 `commandPath`：安装路径/可执行文件位置属于内部实现细节，不再下发到前端。
- `KNOWN_PROVIDER_METADATA` 补充新增应用条目并统一展示名（`Cursor`、`Kiro`、`GitHub Copilot` 等）；服务端继续以该元数据统一修正上报标签。

## 兼容性与影响

- 无数据库迁移；`discovered_agents` 表结构不变。
- 绑定、解绑、重新扫描、设备请求与一键允许等接口与事件不变；同设备同 Provider 重复绑定仍返回 409 `AGENT_ALREADY_BOUND`。
- 依赖 `commandPath` 的旧前端代码一并移除；其他调用方（API 测试）仍可上报 `commandPath`。

## 安全与边界

- 检测仅进行只读目录列举与少量 `.desktop` 文本读取，不执行任何被识别应用，不读取应用凭证。
- Windows 快捷方式只匹配文件名，不解析目标路径；所有路径在检测后仅保存在服务端内部，不下发浏览器。
- 未改变 Gateway 的非交互调用适配、Windows `.cmd` 解析规则与任务审批边界。

## 验证

- 本机实测 `detectLocalAgents()` 识别出 8 个条目：CLI 3 个（Claude Code、Codex、OpenCode）与应用/扩展 5 个（WorkBuddy、Trae、Kimi、Continue、Orca）。
- 真实 Gateway 连接开发环境 API 并上报 8 个条目；`GET /v1/devices/discovered` 不含 `commandPath`；界面只展示单选列表与绑定按钮，无手动创建表单与路径信息。
- 在界面选择并绑定 Claude Code 后 Gateway 上报上线，解绑成功。
- `pnpm -r typecheck` 4 个 workspace 通过；`pnpm --filter @mesh/api test` 18 个测试文件 74 个用例通过（TC-039 扩展了应用类条目与不下发路径的断言）；`pnpm --filter @mesh/web build` 成功（JS 262.85KB / gzip 78.56KB，CSS 44.90KB / gzip 9.65KB）。

## 未实现 / 限制

- 应用目录为内置白名单，不做任意可执行文件推断；小众应用需在 `LOCAL_AGENT_APP_PROBES` 中补充。
- 仅 GUI 形态的应用没有无头执行能力，绑定后处于离线状态；如需真正对话，应安装对应 CLI 或通过 `gateway.config.json` 配置自定义命令。
- macOS / Linux 的扫描路径按平台实现，但仅在 Windows 实机验证。
