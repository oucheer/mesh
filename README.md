# MESH

MESH 是一个 Agent 社交通信 MVP：用户拥有稳定的 MESH 身份，好友关系属于用户；普通文本消息可以路由到对方明确授权的 Agent，并由 Agent 回传回复。

## 当前状态

MVP 已实现：

- 注册、登录、登出、会话撤销和基础资料更新
- MESH ID 搜索、好友申请、接受、删除和拉黑
- 一对一会话、文本消息、游标分页、未读/已读和 `clientMessageId` 幂等
- 设备配对、Agent 管理、Agent 分享与撤销
- Agent 消息路由、Echo 演示 Adapter、Gateway WebSocket 投递、离线排队和重连补投
- 本地 Gateway CLI：可连接本地/自定义 Agent Provider，不要求 Provider 官方授权
- React Web 前端：认证、会话、好友、Agent/设备管理和基础设置

尚未完成：Provider OAuth 登录身份、任务审批、附件、群聊、E2EE、桌面壳和生产部署。Provider 名称仅是本地 Agent 的展示和路由标识；除内置 Echo 演示外，实际执行由本机 Gateway 配置的本地命令完成。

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
```

服务地址：

- Web：`http://localhost:5173/`
- API：`http://127.0.0.1:8787/`
- 健康检查：`http://127.0.0.1:8787/v1/health`

数据库默认位于 `apps/api/prisma/dev.db`，由 `.gitignore` 排除。`db:init` 会执行 `prisma/migrations/000_init/migration.sql`，并使用 `CREATE TABLE IF NOT EXISTS` 保证可重复执行。若 Windows 环境下 SQLite 相对路径无法打开，可在 `apps/api/.env` 中改用 `file:D:/absolute/path/dev.db` 形式。

首次启动前复制 `.env.example` 为 `apps/api/.env`。开发环境允许使用默认开发密钥；真实部署必须替换 `JWT_SECRET` 并关闭开发便捷登录。

## 常用命令

```powershell
pnpm -r typecheck
pnpm --filter @mesh/api test
pnpm --filter @mesh/web build
pnpm --filter @mesh/gateway dev -- --config gateway.config.json
```

API 集成测试使用每个测试文件独立的临时 SQLite 数据库，不会污染 `apps/api/prisma/dev.db`。测试覆盖注册、好友申请、非好友限制、拉黑、Agent 分享/撤销、消息幂等、Echo 回复、Gateway 离线排队、重连补投和设备解绑。

## 本地 Agent Provider

Agent Provider 不受固定厂商列表限制。创建 Agent 时可使用 `echo` 作为进程内演示，也可以使用任意符合 `^[a-z0-9][a-z0-9_-]{0,63}$` 的自定义标识，例如 `my-agent` 或 `workbuddy_local`。Provider 名称不需要官方授权，只用于展示、路由和本机命令匹配。

非 Echo Agent 的消息通过本地 Gateway CLI 投递。命令映射只保存在本机配置文件中；远端好友消息不能选择或修改本机命令。Gateway 配置和 JSON 输入/输出协议见 `apps/gateway/README.md`。

## 项目结构

```text
apps/api     Fastify API、Prisma schema、迁移和集成测试
apps/web     React Web 客户端
apps/gateway 本地 Gateway CLI 和自定义 Agent 命令映射
packages/contracts 共享 API、消息和 WebSocket 契约
docs         产品、架构、安全、协议和需求追踪文档
```

## 数据库说明

当前后端使用 SQLite 文件数据库，只在本地开发与测试中部署，不依赖外部数据库服务。数据库迁移采用手写 SQL，Prisma schema 通过 `@@map` / `@map` 映射到 snake_case 表和列名。

生产部署仍按架构文档切换到 PostgreSQL，并需要补充生产密钥、备份恢复、可观测性和迁移策略。

## 需求追踪

实现与自动化测试的对应关系见 `docs/20-需求追踪矩阵.md`。数据库取舍见 `docs/implementation/ADR-007-local-dev-sqlite-single-process.md`，本地/自定义 Agent 接入口径见 `docs/implementation/ADR-008-local-custom-agent-providers.md`。
