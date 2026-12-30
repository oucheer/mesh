-- Phase 2：任务请求、人工审批与事件审计。
-- 与 000_init 一样为手写迁移（ADR-007），由 db:init 按目录顺序执行。

CREATE TABLE IF NOT EXISTS "tasks" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "message_id" TEXT NOT NULL,
    "conversation_id" TEXT NOT NULL,
    "requester_user_id" TEXT NOT NULL,
    "owner_user_id" TEXT NOT NULL,
    "agent_id" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'awaiting_approval',
    "goal" TEXT NOT NULL,
    "scope_json" TEXT NOT NULL,
    "result_body" TEXT,
    "error_code" TEXT,
    "attempt_number" INTEGER NOT NULL DEFAULT 1,
    "expires_at" DATETIME NOT NULL,
    "started_at" DATETIME,
    "finished_at" DATETIME,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "tasks_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "messages" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "tasks_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "conversations" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "tasks_requester_user_id_fkey" FOREIGN KEY ("requester_user_id") REFERENCES "users" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "tasks_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "tasks_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "tasks_message_id_key" ON "tasks"("message_id");
CREATE INDEX IF NOT EXISTS "tasks_owner_user_id_status_created_at_idx" ON "tasks"("owner_user_id", "status", "created_at");
CREATE INDEX IF NOT EXISTS "tasks_requester_user_id_status_created_at_idx" ON "tasks"("requester_user_id", "status", "created_at");
CREATE INDEX IF NOT EXISTS "tasks_conversation_id_idx" ON "tasks"("conversation_id");

CREATE TABLE IF NOT EXISTS "task_approvals" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "task_id" TEXT NOT NULL,
    "approver_user_id" TEXT NOT NULL,
    "requested_scope" TEXT NOT NULL,
    "decision" TEXT,
    "decision_note" TEXT,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decided_at" DATETIME,
    "expires_at" DATETIME NOT NULL,
    CONSTRAINT "task_approvals_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "task_approvals_approver_user_id_fkey" FOREIGN KEY ("approver_user_id") REFERENCES "users" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "task_approvals_task_id_key" ON "task_approvals"("task_id");

CREATE TABLE IF NOT EXISTS "task_events" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "task_id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "actor_user_id" TEXT,
    "detail" TEXT,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "task_events_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "task_events_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "task_events_task_id_created_at_idx" ON "task_events"("task_id", "created_at");
