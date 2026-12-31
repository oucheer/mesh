# 本地 Gateway CLI

Gateway 是本地 Agent 的出站连接代理：启动后自动识别本机已安装的 Agent 应用（不区分 CLI 与 IDE/桌面应用/IDE 扩展），上报给 MESH，由用户在网页上选择并绑定；绑定后的 Agent 可接收好友消息与经审批的任务。

## 快速开始（免配对码）

```powershell
# 仓库根目录
pnpm --filter @mesh/api db:init
pnpm dev:api    # 另一个终端
pnpm dev:web    # 另一个终端
pnpm dev:gateway
```

1. 首次启动时 Gateway 会调用 `POST /v1/devices/requests` 创建接入请求，并在终端打印类似地址：
   `http://127.0.0.1:5173/?bindDevice=<requestId>`
2. 在浏览器中打开该地址（先登录 MESH），页面会停在「Agent 与设备」，在“待接入的本地设备”卡片上点击 **允许绑定**。
3. Gateway 轮询到批准结果后自动保存设备凭证（`<config>.credentials.json`，等同于本机设备身份，已在 `.gitignore` 中排除，请勿提交或共享），随后连接 `/v1/ws/gateway` 并上报本机检测到的 Agent。
4. 刷新/等待约 5 秒，本机识别到的 Agent 应用会以选项列表出现在设备下方；选择一项后点击 **绑定所选 Agent** 即可创建 Agent，可被无头调用的 CLI Agent 在收到 `agent_assigned` 后立即上线，可开始接收消息与任务。

设备凭证有效期由服务端控制，撤销设备后旧凭证立即失效。若需要在无浏览器的环境接入，仍保留旧版配对码流程：

```powershell
pnpm --filter @mesh/gateway dev -- --pairing-code <配对码>
# 或通过环境变量 MESH_PAIRING_CODE 传入
```

## 自动识别的本地 Agent 应用

不区分 CLI 与 IDE/桌面应用：扫描 `PATH` 与常见安装目录（npm 全局、pnpm、`~/.local/bin`、`~/.bun/bin`、`~/.cargo/bin`、Homebrew 等），同时检测桌面/IDE 安装位置（Windows 开始菜单与桌面快捷方式、`%LOCALAPPDATA%\Programs` 等应用目录；macOS `/Applications`；Linux `.desktop` 与 `/opt`）以及 VS Code 系 IDE 扩展目录中的 Agent 扩展，找到即上报，无需填写任何配置：

**内置 CLI 适配（可无头调用）**

| Provider 标识 | Agent | 查找的可执行文件 | 非交互调用方式 |
| --- | --- | --- | --- |
| `claude_code` | Claude Code | `claude` | `claude -p`（提示词经 stdin） |
| `codex` | Codex | `codex` | `codex exec --skip-git-repo-check -`（stdin） |
| `opencode` | OpenCode | `opencode` | `opencode run -- <提示词>` |
| `gemini` | Gemini CLI | `gemini` | `gemini -p <提示词>` |
| `cursor` | Cursor | `cursor-agent` | `cursor-agent -p <提示词>` |
| `qwen` | Qwen Code | `qwen` | `qwen -p <提示词>` |
| `aider` | Aider | `aider` | `aider --message <提示词>` |
| `copilot` | GitHub Copilot | `copilot` | `copilot -p <提示词>` |
| `goose` | Goose | `goose` | `goose run --text <提示词>` |
| `amp` | Amp | `amp` | `amp -x <提示词>` |
| `droid` | Droid | `droid` | `droid exec <提示词>` |
| `kiro` | Kiro | `kiro-cli` | `kiro-cli chat --no-interactive <提示词>` |
| `crush` | Crush | `crush` | `crush run <提示词>` |
| `cline` | Cline | `cline` | `cline <提示词>` |
| `codebuddy` | CodeBuddy | `codebuddy` | `codebuddy -p <提示词>` |

**桌面应用 / IDE / 扩展识别（仅识别时 `source=app`，不会当作 CLI 启动）**

- IDE 与编辑器：Cursor、Kiro、Windsurf、Trae（含 Trae CN / TRAE SOLO）、Qoder、Antigravity、Zed、Warp、VS Code 系 IDE 中的 Agent 扩展。
- 桌面应用：Claude、Kimi、Orca、WorkBuddy、Warp 等。
- IDE 扩展：Continue（`continue.continue`）、Kimi Code（`moonshot-ai.kimi-code`）、Cline（`saoudrizwan.claude-dev`）、Roo Code、Kilo Code、GitHub Copilot Chat。
- 仅识别到桌面/IDE/扩展的条目同样会上报并可在网页绑定；由于没有可用的非交互入口，其 Agent 会保持离线，需要安装对应 CLI 或在 `gateway.config.json` 中为该 `agentId` 配置自定义命令后才可执行。
- 检测目录 `LOCAL_AGENT_APP_PROBES` 在 `src/providers.ts` 中集中维护，新增应用只需补一条记录。

- Gateway 每 60 秒重新识别一次；网页设备卡片上的“重新识别”（协议仍为 `rescan_agents`）会立刻触发一次扫描。
- 版本通过 CLI `<cli> --version` 探测（5 秒超时，结果缓存 10 分钟）；仅应用形态的条目不探测版本。探测失败/被安全策略拦截时仍视为已识别。
- 运行使用各 CLI 用户自己的登录状态；Gateway 不保存任何厂商凭证，也不会附加跳过权限确认的参数（如 `--dangerously-skip-permissions`、`--yolo`）。
- Windows 上若命令是 npm 生成的 `.cmd` 包装脚本，Gateway 会解析到真实 `.exe`/JS 入口直接启动；无法解析且提示词必须以参数传递时会拒绝执行（`AGENT_UNSAFE_LAUNCH`），避免提示词经 `cmd.exe` 解释造成命令注入。

## 自定义命令配置（可选，兼容旧版）

`gateway.config.json` 可继续声明自定义 Agent 命令（`echo` 以外的任意 Provider，或需要覆盖内置适配器时）：

```json
{
  "apiUrl": "http://127.0.0.1:8787",
  "webUrl": "http://127.0.0.1:5173",
  "deviceName": "我的工作站",
  "agents": [
    {
      "agentId": "替换为 MESH Agent ID",
      "provider": "my-agent",
      "command": "D:/Apps/my-agent/agent.exe",
      "args": ["--stdio"],
      "timeoutMs": 120000,
      "taskCommand": "D:/Apps/my-agent/task-runner.exe",
      "taskArgs": ["--task-stdio"],
      "taskCwd": "D:/Apps/my-agent",
      "allowedTools": ["read_files"],
      "taskTimeoutMs": 300000
    }
  ]
}
```

- `agents[]` 中的 `agentId` 优先使用显式自定义命令；未列出的已绑定 Agent 使用内置自动检测适配器。
- 自定义 `command`（普通消息）从 stdin 读取一行 JSON（Gateway 的 `deliver` 事件），把 stdout 作为回复文本（≤8000 字符）。
- 自定义 `taskCommand` 从 stdin 读取一行 JSON `{ "taskId", "goal", "scope", "expiresAt" }`；`allowedTools` 默认空数组（不允许任何工具）。任务命令 stdout 为结果文本，或输出含 `result` / `artifacts` 的 JSON 对象；`artifacts[].path` 必须位于 `taskCwd`（否则 `cwd`）之内，最多 5 个、每个 ≤5MB，仅支持 PNG/JPEG/GIF/WebP/PDF/TXT，上传失败/越界/类型不支持会回传对应错误码而不会伪造成功。
- `--config`、`--api`、`--web`、`--pairing-code` 参数也可用；对应环境变量为 `MESH_GATEWAY_CONFIG`、`MESH_API_URL`、`MESH_WEB_URL`、`MESH_PAIRING_CODE`、`MESH_DEVICE_NAME`。

## 协议要点

- 出站连接：`ws://<api>/v1/ws/gateway?token=<deviceToken>`，30 秒心跳；断开后 5 秒自动重连，凭证被撤销（关闭码 1008）时退出并提示重新接入。
- 服务端 → Gateway：`ready`（含待补投消息/任务与设备已绑定的 `agents`）、`agent_assigned`、`agent_unassigned`、`rescan_agents`、`deliver`、`deliver_task`、`cancel_task`、`revoke`。
- Gateway → 服务端：`heartbeat`、`device_discovery`、`agent_status`、`ack`、`agent_reply`、`task_update`。
- 内置适配器的任务白名单默认为 `["read_files", "shell"]`，但任务仍只在所有者审批全部通过后才会投递；未配置任务命令的自定义 Agent 会明确失败（`TASK_EXECUTION_NOT_CONFIGURED`），工具超出白名单返回 `TASK_TOOL_NOT_ALLOWED`。
- 普通消息失败会在会话中回传明确的错误文本与 `ack: failed`；任务超时/非零退出/启动失败分别回传 `TASK_TIMEOUT` / `AGENT_EXIT_NONZERO` / `AGENT_SPAWN_FAILED`。
- Gateway 进程内按 `taskId` 去重，重启后的重复执行风险由服务端终态与任务 ID 约束降低。

决策细节见 `docs/implementation/ADR-015-local-agent-autodiscovery-one-click-binding.md` 与 `docs/implementation/ADR-008-local-custom-agent-providers.md`、`ADR-009`、`ADR-010`。
