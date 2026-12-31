-- P3：多级/条件审批（Agent 审批策略 + 顺序审批步骤）与 Provider OAuth 登录身份。

ALTER TABLE "agents" ADD COLUMN "approval_policy" TEXT NOT NULL DEFAULT '{"mode":"owner_only"}';

CREATE TABLE IF NOT EXISTS "task_approval_steps" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "task_id" TEXT NOT NULL,
    "step" INTEGER NOT NULL,
    "approver_user_id" TEXT NOT NULL,
    "approver_role" TEXT NOT NULL,
    "requested_scope" TEXT NOT NULL,
    "decision" TEXT,
    "decision_note" TEXT,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decided_at" DATETIME,
    "expires_at" DATETIME NOT NULL,
    CONSTRAINT "task_approval_steps_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "task_approval_steps_approver_user_id_fkey" FOREIGN KEY ("approver_user_id") REFERENCES "users" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "task_approval_steps_task_id_step_key" ON "task_approval_steps"("task_id", "step");
CREATE INDEX IF NOT EXISTS "task_approval_steps_approver_user_id_decision_idx" ON "task_approval_steps"("approver_user_id", "decision");

CREATE TABLE IF NOT EXISTS "oauth_states" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "state_hash" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "intent" TEXT NOT NULL,
    "user_id" TEXT,
    "code_verifier" TEXT,
    "expires_at" DATETIME NOT NULL,
    "used_at" DATETIME,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS "oauth_states_state_hash_key" ON "oauth_states"("state_hash");
CREATE INDEX IF NOT EXISTS "oauth_states_expires_at_idx" ON "oauth_states"("expires_at");

CREATE TABLE IF NOT EXISTS "oauth_login_codes" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "code_hash" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "expires_at" DATETIME NOT NULL,
    "used_at" DATETIME,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS "oauth_login_codes_code_hash_key" ON "oauth_login_codes"("code_hash");
