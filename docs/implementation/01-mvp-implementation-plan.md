# MESH MVP 实施计划（阶段 0 输出）

日期：2026-12-30
状态：S1–S8 已交付；2026-12-31 续做 Phase 2 任务审批与 P1 增强（ADR-009），随后按计划完成 P2 收尾（ADR-010）；再按下一阶段建议完成多级/条件审批（Agent `approvalPolicy` + 顺序审批步骤）、S3 兼容对象存储驱动与 `/v1/health/ready`、可配置 Provider OAuth 登录身份（ADR-011）；随后补齐隐私策略真实执行（在线状态可见性修复、好友申请策略）与个人数据导出（ADR-012）；再完成管理员审计运维（全量审计、后台导出任务队列、保留期限清理）、通知 Webhook 渠道与附件内容安全扫描（ADR-013）；随后完成 Apple 风格界面重构、动效系统、⌘K 快速跳转与浏览器桌面通知（ADR-014），并形成开源复用调研（docs/21）；随后按用户反馈重做本地 Agent 接入体验：免配对码设备请求、Gateway 自动发现本地 Agent CLI（Claude Code/Codex/OpenCode 等 15 种）与网页一键绑定（ADR-015）；再按路线图 Phase 3 交付群聊（按默认产品规则：好友建群/上限 50、群主与成员角色、群消息广播与成员级已读、群内 Agent 对话、群附件鉴权、搜索与撤回、账号注销群主转移；ADR-016）。群聊仍待产品确认/未实现项：群内任务请求与产物可见范围、邀请链接自定义有效期与免审批开关、@ 全体成员、群聊 E2EE、新成员是否可见入群前历史；群公告、@ 提及、邀请链接与入群审批已按默认规则实现（ADR-018）；2026-12-31 再按用户反馈简化 Agent 绑定设计：本地 Agent 识别扩展到 IDE/桌面应用与 VS Code 系扩展（`source=cli|app`），前端仅展示识别结果单选列表与绑定操作，不再暴露手动创建表单、安装路径、版本等内部细节（ADR-017）；Agent 识别限制：应用目录为内置白名单，仅 GUI 形态的 Agent 应用绑定后无可无头执行能力（保持离线）。仍保留的外部阻塞/未决项：自动发现适配按各 CLI 当前非交互用法实现，尚未对所有 Provider 做真实模型调用联调；真实 Provider OAuth 需官方资格与部署方凭证（框架已实现、默认关闭）、企业级多审批人/会签规则未定义、E2EE/Tauri/生产 PostgreSQL+Redis 部署（当前环境不可验证，见 ADR-011/ADR-016）。

## 1. 技术选型与理由

| 决策 | 选择 | 理由 |
|---|---|---|
| 包管理 | pnpm monorepo | Prompt 明确声明 pnpm 为仓库包管理器 |
| 后端 | Node 24 + TypeScript + Fastify + Prisma | 轻量单体，类型安全，Prisma 支持从 SQLite 平滑迁往 PostgreSQL |
| 实时层 | `ws`（与 API 同进程） | MVP 规模内最简可靠方案；Web 客户端与 Gateway 共用一套鉴权与事件模型 |
| 认证 | 原生注册/登录；scrypt 密码哈希；短期 JWT + 服务端可撤销 session | 满足“可撤销、短期凭证”安全要求；开发登录仅 `APP_ENV=development` 生效 |
| 数据库 | SQLite（开发/测试）→ PostgreSQL（生产目标，见 ADR-007） | 无本地 Postgres 依赖即可复现与测试；Schema 保持可迁移 |
| 前端 | React 18 + Vite | 响应式 SPA，覆盖 P0 页面 |
| Gateway | Node CLI 进程，出站 WSS/WS | 与架构文档一致：不开放入站端口，设备级凭证 |
| Agent Adapter | 统一 Adapter 接口 + echo 演示 Adapter（明确标注） | 真实 Provider 需官方资格与凭证，本阶段不伪造接入状态 |

## 2. 切片计划（每个切片提交一次）

1. **S1 工程基础**：workspace、contracts 包（错误码、消息类型、WS 事件）、API 骨架、Prisma Schema、迁移、环境变量示例。
2. **S2 身份与资料**：注册/登录/登出、JWT+session、`/v1/me`、资料更新、开发登录（仅 development）、审计事件。
3. **S3 好友**：精确 handle 查询、申请/接受/拒绝/撤回、删除、拉黑/解除、限流、好友会话自动建立。
4. **S4 会话与消息**：direct 会话、消息持久化、`client_message_id` 幂等、游标分页、已读回执、投递状态。
5. **S5 设备/Agent/授权**：一次性配对码、设备凭证、Agent 实例 CRUD、Agent 分享授权与撤销、WS 网关连接与心跳。
6. **S6 路由与回复**：权限四层校验、路由目标选择、离线排队、重连补投、ACK 状态、echo Adapter 回传回复。
7. **S7 Web 前端**：登录/注册、会话列表与聊天、好友与添加好友、Agent 管理、个人主页与设置；真实 API 事件驱动。
8. **S8 测试与收尾**：Vitest 集成测试映射 TC-001 ~ TC-014 关键用例、README 更新、`docs/20` 追踪矩阵更新、验证记录。

## 3. 验收映射（本计划承诺的测试范围）

- TC-001 注册唯一 ID；TC-004/005 好友申请与重复处理；TC-006 非好友拒发；TC-007 授权 Agent 消息往返；TC-008 未授权 Agent 拒绝；TC-009 离线排队与补投；TC-010 幂等；TC-012 撤销分享生效；TC-013 设备解绑凭证失效；TC-014 拉黑拦截。
- 任务请求（TC-011/016）在契约与类型中保留，但 MVP 不实现执行，`task_request` 一律被显式拒绝并写入审计。

## 4. 明确不做（本阶段）

- 真实 Provider OAuth/CLI/App Server 接入（无资格与凭证，仅保留 Adapter 接口）。
- 远程任务执行、Shell、文件操作、附件、群聊、E2EE。
- Tauri 桌面壳、移动原生端。
- 生产 PostgreSQL/Redis/消息队列部署（记录 ADR-007 偏差与迁移路径）。
