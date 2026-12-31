-- P7：群聊会话（Phase 3）。会话增加标题 / 群主 / 解散时间；成员增加角色与加入时间。
-- 说明：SQLite 的 ALTER TABLE ADD COLUMN 不支持非常量默认值，因此 joined_at 先以可空列加入再回填，
-- 新建成员由 Prisma 写入当前时间。

ALTER TABLE "conversations" ADD COLUMN "title" TEXT;
ALTER TABLE "conversations" ADD COLUMN "owner_user_id" TEXT;
ALTER TABLE "conversations" ADD COLUMN "dissolved_at" DATETIME;

ALTER TABLE "conversation_members" ADD COLUMN "role" TEXT NOT NULL DEFAULT 'member';
ALTER TABLE "conversation_members" ADD COLUMN "joined_at" DATETIME;

UPDATE "conversation_members" SET "joined_at" = CURRENT_TIMESTAMP WHERE "joined_at" IS NULL;

CREATE INDEX IF NOT EXISTS "conversations_type_idx" ON "conversations"("type");
CREATE INDEX IF NOT EXISTS "conversation_members_conversation_id_role_idx" ON "conversation_members"("conversation_id", "role");
