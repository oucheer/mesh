-- P6：本地 Agent 自动发现与一键绑定（设备接入请求、发现结果）。
-- 设备接入请求允许 Gateway 免手动配对码接入：网关创建请求并轮询，登录用户在网页点击允许后设备归属该用户。

CREATE TABLE IF NOT EXISTS "device_requests" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "poll_token_hash" TEXT NOT NULL,
    "device_name" TEXT NOT NULL,
    "platform" TEXT NOT NULL DEFAULT 'unknown',
    "gateway_version" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "user_id" TEXT,
    "device_id" TEXT,
    "device_token_encrypted" TEXT,
    "expires_at" DATETIME NOT NULL,
    "approved_at" DATETIME,
    "denied_at" DATETIME,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "device_requests_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "device_requests_poll_token_hash_key" ON "device_requests"("poll_token_hash");
CREATE INDEX IF NOT EXISTS "device_requests_status_expires_at_idx" ON "device_requests"("status", "expires_at");

CREATE TABLE IF NOT EXISTS "discovered_agents" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "device_id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "command_path" TEXT NOT NULL,
    "version" TEXT,
    "detected_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "discovered_agents_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "devices" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "discovered_agents_device_id_key_key" ON "discovered_agents"("device_id", "key");
