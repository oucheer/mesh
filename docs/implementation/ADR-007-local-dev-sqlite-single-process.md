# ADR-007：MVP 本地开发使用 SQLite 与单进程简化投递

状态：已采纳（开发/测试环境）

## 背景

架构文档建议 PostgreSQL + Redis + 消息队列。当前开发环境没有可用的 PostgreSQL/Docker，而 MVP 必须可复现构建、可运行测试。

## 决策

- 开发与测试使用 Prisma + SQLite（单文件数据库）。
- 本机 schema-engine 无法启动（`prisma migrate/db push` 报 "Schema engine error"），因此基线迁移为手写 SQL（`apps/api/prisma/migrations/000_init/migration.sql` 等），通过 `pnpm db:init`（`apps/api/scripts/db-init.mjs`，使用 Node 22 内置 `node:sqlite`）按目录顺序应用，并对已存在的 `messages.recalled_at` 列跳过 `ALTER TABLE` 以保证可重复执行。正常环境下仍可用 `prisma migrate dev`。
- 消息投递采用“先持久化 → WebSocket 推送 → 网关 ACK → 重连补投”的单进程简化方案。
- 生产部署迁移到 PostgreSQL 时按 Prisma provider 切换执行迁移；投递层再引入真正的队列/outbox。

## 影响

- 单进程重启期间队列不丢失（消息在数据库中），但无水平扩展能力；这是已知限制，不是宣称的可靠性等级。
- `docs/13` 的容量与可用性目标不适用于本开发形态。
- 回滚方式：Schema 不含 SQLite 特有类型，可切换 provider 后重新 `prisma migrate`。
