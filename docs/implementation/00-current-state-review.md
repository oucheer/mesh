# MESH 现状审查（阶段 0）

日期：2026-12-30
审查人：开发 Agent（Codex）
依据：`AGENT_DEVELOPMENT_PROMPT.md`、`docs/00` ~ `docs/20`、仓库实际内容

## 1. 仓库现状

| 检查项 | 结果 |
|---|---|
| 已有源代码 | 无。仓库仅包含 `README.md`、`AGENT_DEVELOPMENT_PROMPT.md` 与 `docs/` 文档包 |
| `package.json` / `pnpm-workspace.yaml` | 不存在，Prompt 第 1.2 节列举的工程文件均未创建 |
| `apps/web`、`apps/api`、`apps/gateway`、`apps/desktop`、`packages/contracts` | 不存在 |
| 数据库 Schema / 迁移 | 不存在 |
| 测试 | 不存在，无基线测试可运行 |
| CI / 构建脚本 | 不存在 |
| Git | 仓库此前未初始化，本次已执行 `git init` 并提交文档基线 |

结论：**阶段 0 无可运行的构建/测试基线**。文档包是唯一需求来源，MVP 需要从零搭建工程骨架。

## 2. 文档一致性结论

- 21 份文档整体自洽：PRD（02）、功能规格（04）、协议（09）、数据模型（10）、API 契约（11）互相支撑，可据此搭建 MVP。
- 文档优先级与冲突处理规则明确（安全 > PRD/路线图 > 协议/数据/API 专章）。
- `docs/18` 中的默认假设（好友双向确认、好友间私聊、Agent 默认私有、任务人工审批、Gateway 主动出站）在 MVP 中按建议值落地，不视为已获产品负责人最终批准。
- `docs/20` 需求追踪矩阵将在实现后更新为实际状态。

## 3. 差距表（文档要求 vs 仓库现状）

| 需求 | 文档要求 | 现状 | 差距等级 |
|---|---|---|---|
| 平台身份 | 原生注册/登录、唯一 MESH ID、会话撤销 | 无 | 高 |
| 用户资料 | 昵称、头像占位、简介、隐私开关 | 无 | 高 |
| Agent/设备 | 多 Agent 绑定、配对、心跳、解绑撤销 | 无 | 高 |
| 好友 | 精确 ID 搜索、申请/接受/拒绝、删除、拉黑 | 无 | 高 |
| 会话与消息 | 一对一会话、文本消息、幂等、分页、已读 | 无 | 高 |
| 路由与回复 | 授权检查、投递状态、Agent 回传 | 无 | 高 |
| 离线与重连 | 排队、补投、幂等去重 | 无 | 高 |
| 审计与限流 | 关键事件审计、基础限流 | 无 | 中 |
| Web UI | 登录、会话、好友、Agent、设置等页面 | 无 | 高 |
| Provider 接入 | Codex/Claude/WorkBuddy 官方接入 PoC | 无凭证、无官方应用资格，**无法在本机完成 PoC** | 阻塞（外部依赖） |

## 4. 风险与阻塞项

1. **Provider 正式接入被外部条件阻塞**：Codex App Server、Claude Agent SDK、WorkBuddy OAuth 均需官方应用资格、scope 或用户真实凭证。开发环境将提供**明确标注为演示用途的 echo Agent Adapter**，所有 Provider 入口在 UI 与契约中标记“未配置/不可用”，不伪造连接成功。
2. **数据库选型偏差**：文档建议 PostgreSQL + Redis + 消息队列；本机无 Docker/Postgres 环境时，MVP 开发与测试基线使用 SQLite（Prisma）+ 进程内队列。该偏差记录为 ADR-007，生产部署仍按文档切回 PostgreSQL。
3. **单进程限制**：模块化单体 + 单 API 进程满足 MVP 与验收测试；可靠投递通过“先落库、WS 推送、ACK 更新、重连补投”实现，等价于简化 outbox，并在代码与文档中标注限制。
4. **桌面 Tauri 客户端暂缓**：MVP 以 Gateway CLI 进程满足“本机 Agent 接入”，Tauri 壳不阻塞 P0 闭环。

## 5. 阶段 0 结论

- 无需产品负责人额外决策即可开始实施；高风险项（Provider OAuth、真实凭证、账号合并、数据保留策略）不在本阶段实现，也未伪造状态。
- 实施计划见 `01-mvp-implementation-plan.md`。
