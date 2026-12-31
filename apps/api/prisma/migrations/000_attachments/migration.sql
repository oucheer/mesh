-- 附件元数据：文件内容保存在服务端私有存储目录，数据库仅保存引用与限制信息。

CREATE TABLE IF NOT EXISTS "attachments" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "uploader_user_id" TEXT NOT NULL,
    "message_id" TEXT,
    "file_name" TEXT NOT NULL,
    "mime_type" TEXT NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "storage_key" TEXT NOT NULL,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "attachments_uploader_user_id_fkey" FOREIGN KEY ("uploader_user_id") REFERENCES "users" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "attachments_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "messages" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "attachments_message_id_key" ON "attachments"("message_id");
CREATE UNIQUE INDEX IF NOT EXISTS "attachments_storage_key_key" ON "attachments"("storage_key");
CREATE INDEX IF NOT EXISTS "attachments_uploader_user_id_idx" ON "attachments"("uploader_user_id");
