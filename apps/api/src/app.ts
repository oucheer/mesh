import Fastify from "fastify";
import websocket from "@fastify/websocket";
import { AppError } from "./errors.js";
import { registerAuthRoutes } from "./routes/auth.js";
import { registerFriendRoutes } from "./routes/friends.js";
import { registerConversationRoutes } from "./routes/conversations.js";
import { registerDeviceRoutes } from "./routes/devices.js";
import { registerAgentRoutes } from "./routes/agents.js";
import { registerRealtimeRoutes } from "./routes/realtime.js";
import { registerTaskRoutes } from "./routes/tasks.js";
import { registerNotificationRoutes } from "./routes/notifications.js";
import { registerMessageRoutes } from "./routes/messages.js";
import { registerAttachmentRoutes } from "./routes/attachments.js";
import { registerAuditRoutes } from "./routes/audit.js";
import { registerOAuthRoutes } from "./routes/oauth.js";
import { registerExportRoutes } from "./routes/export.js";
import { registerAdminRoutes } from "./routes/admin.js";
import { loadAuthUser } from "./auth/session.js";
import { db } from "./db.js";
import { storageHealth } from "./services/storage.js";

export async function buildApp() {
  const app = Fastify({
    logger: { level: "warn" },
    bodyLimit: 128 * 1024,
  });
  await app.register(websocket, { options: { maxPayload: 256 * 1024 } });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AppError) {
      reply.code(error.statusCode).send({
        error_code: error.errorCode,
        message: error.message,
        request_id: request.id,
      });
      return;
    }
    request.log.warn({ err: error }, "unhandled error");
    reply.code(500).send({
      error_code: "INTERNAL_ERROR",
      message: "服务器内部错误",
      request_id: request.id,
    });
  });

  app.addHook("onRequest", async (request) => {
    if (request.routeOptions.url?.startsWith("/v1/") && !request.routeOptions.url?.startsWith("/v1/health")) {
      try {
        request.authUser = await loadAuthUser(request);
      } catch {
        // 未登录请求继续进入路由，由 requireAuth 决定是否拒绝
      }
    }
  });

  app.get("/v1/health", async () => ({ ok: true }));

  /** 就绪检查：数据库可查询且存储驱动可用；失败返回 503，供部署探针使用。 */
  app.get("/v1/health/ready", async (_request, reply) => {
    let database = false;
    try {
      await db.$queryRaw`SELECT 1`;
      database = true;
    } catch {
      database = false;
    }
    const storage = await storageHealth();
    const ok = database && storage.ok;
    if (!ok) reply.code(503);
    return {
      ok,
      checks: { database, storage: storage.ok, storageDriver: storage.driver },
    };
  });

  registerAuthRoutes(app);
  registerFriendRoutes(app);
  registerConversationRoutes(app);
  registerDeviceRoutes(app);
  registerAgentRoutes(app);
  registerTaskRoutes(app);
  registerNotificationRoutes(app);
  registerMessageRoutes(app);
  registerAttachmentRoutes(app);
  registerAuditRoutes(app);
  registerOAuthRoutes(app);
  registerExportRoutes(app);
  registerAdminRoutes(app);
  registerRealtimeRoutes(app);

  app.addHook("onClose", async () => {
    await db.$disconnect();
  });

  return app;
}
