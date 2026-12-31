-- P5：运维与安全加固（管理员角色、导出任务队列、通知 Webhook 渠道与投递重试）。

ALTER TABLE "users" ADD COLUMN "role" TEXT NOT NULL DEFAULT 'user';

CREATE TABLE IF NOT EXISTS "export_jobs" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "user_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "params_json" TEXT NOT NULL DEFAULT '{}',
    "file_name" TEXT,
    "mime_type" TEXT,
    "size_bytes" INTEGER,
    "storage_key" TEXT,
    "row_count" INTEGER,
    "error_code" TEXT,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "started_at" DATETIME,
    "finished_at" DATETIME,
    "expires_at" DATETIME,
    CONSTRAINT "export_jobs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "export_jobs_user_id_created_at_idx" ON "export_jobs"("user_id", "created_at");

CREATE TABLE IF NOT EXISTS "notification_webhooks" (
    "user_id" TEXT NOT NULL PRIMARY KEY,
    "url" TEXT NOT NULL,
    "secret_cipher" TEXT NOT NULL,
    "enabled" INTEGER NOT NULL DEFAULT 1,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS "notification_deliveries" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "notification_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "last_status_code" INTEGER,
    "last_error" TEXT,
    "next_attempt_at" DATETIME,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "delivered_at" DATETIME
);
CREATE INDEX IF NOT EXISTS "notification_deliveries_status_next_attempt_at_idx" ON "notification_deliveries"("status", "next_attempt_at");
CREATE INDEX IF NOT EXISTS "notification_deliveries_user_id_created_at_idx" ON "notification_deliveries"("user_id", "created_at");
