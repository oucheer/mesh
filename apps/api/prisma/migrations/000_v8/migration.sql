-- P8：群聊增强（ADR-018）。群公告、@提及记录、邀请链接与入群申请。
-- SQLite 的 ALTER TABLE ADD COLUMN 不支持非常量默认值，全部新增可空列。

ALTER TABLE "conversations" ADD COLUMN "announcement" TEXT;
ALTER TABLE "conversations" ADD COLUMN "announcement_updated_at" DATETIME;
ALTER TABLE "messages" ADD COLUMN "mentions" TEXT;

CREATE TABLE IF NOT EXISTS "conversation_invites" (
  "id" TEXT PRIMARY KEY,
  "conversation_id" TEXT NOT NULL,
  "token" TEXT NOT NULL UNIQUE,
  "created_by_id" TEXT NOT NULL,
  "revoked_at" DATETIME,
  "expires_at" DATETIME NOT NULL,
  "created_at" DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "conversation_invites_conversation_id_idx" ON "conversation_invites"("conversation_id");

CREATE TABLE IF NOT EXISTS "conversation_join_requests" (
  "id" TEXT PRIMARY KEY,
  "conversation_id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "handled_by_id" TEXT,
  "created_at" DATETIME DEFAULT CURRENT_TIMESTAMP,
  "handled_at" DATETIME
);
CREATE UNIQUE INDEX IF NOT EXISTS "conversation_join_requests_conversation_id_user_id_key" ON "conversation_join_requests"("conversation_id", "user_id");
CREATE INDEX IF NOT EXISTS "conversation_join_requests_conversation_id_status_idx" ON "conversation_join_requests"("conversation_id", "status");
