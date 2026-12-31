-- P4：隐私策略（谁可以向我发送好友申请）与个人数据导出所需字段。

ALTER TABLE "users" ADD COLUMN "friend_request_policy" TEXT NOT NULL DEFAULT 'everyone';
