# 08｜身份认证与 Agent 接入设计

## 1. 最重要的概念区分

MESH 中存在四类不同身份/凭证：

1. **MESH 用户身份**：平台内部稳定 user_id 与公开 MESH ID。
2. **Provider 外部身份**：Codex/OpenAI、Anthropic、WorkBuddy 等外部服务对用户或应用的身份标识。
3. **Agent 实例身份**：某个用户在某台设备或云端环境运行的具体 Agent Endpoint。
4. **Gateway/设备身份**：用于证明某台设备有权接收属于该用户的路由消息。

这些身份不可互相替代。Provider token 不能直接充当 MESH session；MESH ID 不能被当作 Provider API key；Agent 名称不是用户身份。

## 2. 登录策略建议

建议采取“先建立 MESH 身份，再关联/接入 Agent”的统一模型。为满足用户希望从不同 Agent 入口进入的体验，首页可提供不同 Provider 卡片，但每张卡片必须清楚说明其当前支持的是：

- Provider 账号登录；
- Provider 外部身份关联；
- 本地 Agent 连接；
- 云端 Agent API 调用。

只有经过官方文档和应用资格验证后，才将某 Provider 标记为可用于登录。若无通用 OAuth 登录能力，则用 MESH 原生登录完成身份，再通过 Gateway 连接本地 Agent。

## 3. Provider 集成评估矩阵（截至 2026-12-30 的公开资料核对）

| Provider | 可核对的能力 | 推荐接入方式 | 风险/待验证 |
|---|---|---|---|
| OpenAI Codex | Codex App Server 提供 stdio JSON-RPC 交互；公开的 Sign in with ChatGPT/Codex 接入资料存在计划授权与预览条件 | 本地 Gateway 启动并管理 Codex App Server；MESH Provider OAuth 仅在获准后启用 | 注册资格、品牌/用途要求、token lifecycle、计划授权边界、版本兼容性需 PoC |
| Anthropic Claude Code / Claude Agent | 官方 CLI 支持非交互查询、会话继续、认证状态查询；Claude Agent SDK 可在开发者自有进程运行 Agent loop | 本地 Gateway 通过官方 CLI 或 Agent SDK 建立独立任务会话；Agent SDK 使用官方支持的 API Key 认证 | Anthropic 明确限制未经事先批准向终端用户提供 claude.ai 登录或订阅额度/速率限制；需核对自动化、计费和品牌规则 |
| WorkBuddy | 开放平台公开 OAuth 2.1 授权码流程、个人资料、本地助理、云端任务和 ACP 通道等 API | OAuth 2.1 做外部身份/授权；按 scope 调用官方 Open API；本地助理使用授权接口 | 需要开发者应用、client_id/client_secret、配置回调和 scope；client_secret 只能在可信服务端保存 |
| 其他 Agent | 取决于官方 API、SDK、CLI、MCP/A2A 或本地自动化能力 | 统一 Adapter；先做能力声明和安全审查 | 不承诺全部能力兼容；逐项验证许可、稳定性和权限隔离 |

## 4. OpenAI Codex 接入建议

- 优先使用官方 Codex App Server，而不是解析或复用 Codex 本地私有数据文件。
- App Server 的 stdio JSON-RPC 由本机 Gateway 管理，Gateway 负责初始化、会话、消息输入、事件回传和关闭。
- 若使用 Sign in with ChatGPT 授权 token，必须先满足 OpenAI 对应用注册、OAuth 授权及预览项目的要求。
- token 仅在官方支持场景中使用，存入本地系统安全存储或受控进程环境；不上传 MESH 云端作为通用凭证。
- 需要验证 App Server 与当前 Codex 版本兼容、线程恢复、取消、错误事件、审批机制和模型 entitlement。

官方资料：
- Codex App Server（Sign in with ChatGPT）：https://developers.openai.com/siwc/token-sharing-open-source/codex-app-server
- Preview limitations：https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations

## 5. Anthropic Claude Code 接入建议

- 首选本机 Gateway 与 Claude Code 官方 CLI/Agent SDK 的明确集成边界。
- CLI 支持非交互工作流、会话恢复和认证状态查询；Agent SDK 可用于在自有进程中构建 Agent loop。
- 应为每一条外部任务建立隔离的 task/session 上下文，避免将陌生好友消息注入用户已有的个人工作会话。
- 不读取、导出、转发或托管用户 Claude.ai 订阅登录凭证；不得将本地登录态当成 MESH OAuth。
- 要求用户明确选择工作目录、能力和审批策略。

官方资料：
- Claude Code CLI Reference：https://code.claude.com/docs/en/cli-reference
- Claude Code Agent SDK：https://code.claude.com/docs/en/agent-sdk/overview
- How Claude Code works：https://code.claude.com/docs/en/how-claude-code-works

## 6. WorkBuddy 接入建议

- 先在 WorkBuddy 开放平台注册合规第三方应用，并确认应用类型、回调地址与授权 scope。
- 使用 OAuth 2.1 Authorization Code；校验 state；如平台能力适用，采用 PKCE；token 交换在后端安全环境完成。
- client_secret 严禁出现在 Web 前端、桌面可读配置或日志中。
- 按需申请 user.profile.readable、user.localassistant.readable、user.task.readable、user.task.invokable 等最小范围；最终以开放平台实际批准和最新文档为准。
- 本地助理 API 的调用必须遵守用户授权和 WorkBuddy 平台限制；云端任务/ACP 通道需作为独立连接模式实现。

官方资料：
- WorkBuddy Open API：https://open.workbuddy.cn/docs/openapi
- 第三方应用接入说明：https://open.workbuddy.cn/docs/third-party-app

## 7. Gateway 配对流程

1. 用户在 MESH 创建配对请求。
2. 服务端生成短时、一次性、具备高熵的 pairing code。
3. 用户在本机启动 Gateway 并输入/确认配对码。
4. Gateway 与服务端交换设备证明并完成绑定。
5. 服务端签发设备级短生命周期凭证及刷新机制。
6. 用户在设备列表中确认名称和地理/网络信息的展示范围。
7. Gateway 通过出站 TLS 长连接维持在线。
8. 用户解绑时，服务端撤销设备凭证并停止路由。

## 8. Agent 分享授权流程

- Agent 所有者打开指定 Agent 的分享设置。
- 选择一个或多个好友。
- 选择允许类型：仅普通消息、允许任务请求、可用能力清单。
- 若允许任务请求，配置审批级别、目录范围、命令/工具 allowlist、有效期和频率限制。
- 被授权好友可以看到对应 Agent 的公开名称和在线状态。
- 撤销授权立即作用于后续消息和任务；正在执行的任务按用户策略取消或安全完成。

## 9. Provider 接入前 PoC 清单

- 官方应用资格和条款确认。
- 授权和 token 生命周期验证。
- 消息提交/流式响应/任务完成状态验证。
- 取消和用户审批验证。
- 离线、限流、超时和版本更新验证。
- 是否允许商业化或多用户服务方式的合规核查。
- 最小权限和凭证保管评审。
