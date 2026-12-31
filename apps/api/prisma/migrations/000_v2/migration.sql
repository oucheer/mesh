-- P2 增强：通知偏好、任务重试新 attempt、任务产物、多附件消息与分片上传。
-- SQLite 通过 ALTER TABLE ADD COLUMN 追加可空列，向后兼容已有数据。

ALTER TABLE "tasks" ADD COLUMN "retry_of_task_id" TEXT;
CREATE INDEX IF NOT EXISTS "tasks_retry_of_task_id_idx" ON "tasks"("retry_of_task_id");

-- 一条消息可以携带多个附件：移除 message_id 唯一索引，改为普通索引。
DROP INDEX IF EXISTS "attachments_message_id_key";
CREATE INDEX IF NOT EXISTS "attachments_message_id_idx" ON "attachments"("message_id");

CREATE TABLE IF NOT EXISTS "task_artifacts" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "task_id" TEXT NOT NULL,
    "file_name" TEXT NOT NULL,
    "mime_type" TEXT NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "storage_key" TEXT NOT NULL,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "task_artifacts_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "task_artifacts_storage_key_key" ON "task_artifacts"("storage_key");
CREATE INDEX IF NOT EXISTS "task_artifacts_task_id_idx" ON "task_artifacts"("task_id");

CREATE TABLE IF NOT EXISTS "attachment_uploads" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "uploader_user_id" TEXT NOT NULL,
    "file_name" TEXT NOT NULL,
    "mime_type" TEXT NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "chunk_size" INTEGER NOT NULL,
    "chunk_count" INTEGER NOT NULL,
    "attachment_id" TEXT,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" DATETIME NOT NULL,
    "completed_at" DATETIME
);
CREATE INDEX IF NOT EXISTS "attachment_uploads_uploader_user_id_idx" ON "attachment_uploads"("uploader_user_id");

CREATE TABLE IF NOT EXISTS "notification_preferences" (
    "user_id" TEXT NOT NULL PRIMARY KEY,
    "social_enabled" BOOLEAN NOT NULL DEFAULT true,
    "tasks_enabled" BOOLEAN NOT NULL DEFAULT true,
    "muted_types" TEXT NOT NULL DEFAULT '[]',
    "updated_at" DATETIME NOT NULL
);
