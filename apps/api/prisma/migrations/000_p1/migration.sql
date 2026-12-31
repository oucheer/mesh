-- Phase 2/P1 增强：站内通知、好友备注、消息撤回时间戳。
-- SQLite 通过 ALTER TABLE ADD COLUMN 追加可空列，向后兼容已有数据。

ALTER TABLE "messages" ADD COLUMN "recalled_at" DATETIME;

CREATE TABLE IF NOT EXISTS "notifications" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "user_id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT,
    "resource_type" TEXT,
    "resource_id" TEXT,
    "read_at" DATETIME,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "notifications_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "notifications_user_id_read_at_created_at_idx" ON "notifications"("user_id", "read_at", "created_at");

CREATE TABLE IF NOT EXISTS "friend_remarks" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "owner_user_id" TEXT NOT NULL,
    "friend_user_id" TEXT NOT NULL,
    "remark" TEXT NOT NULL,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "friend_remarks_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "friend_remarks_friend_user_id_fkey" FOREIGN KEY ("friend_user_id") REFERENCES "users" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "friend_remarks_owner_user_id_friend_user_id_key" ON "friend_remarks"("owner_user_id", "friend_user_id");
