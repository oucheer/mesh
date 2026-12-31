import type { FastifyInstance } from "fastify";
import { ERROR_CODES, NOTIFICATION_TYPES, type NotificationType } from "@mesh/contracts";
import { db } from "../db.js";
import { AppError } from "../errors.js";
import { requireAuth } from "../auth/session.js";
import { emitToUser } from "../services/realtime.js";
import { recordAudit } from "../services/audit.js";
import { getNotificationPreferences, toNotificationDTO } from "../services/notifications.js";
import { getWebhookConfig, updateWebhookConfig } from "../services/webhook.js";

const VALID_NOTIFICATION_TYPES = new Set<string>(NOTIFICATION_TYPES);

export function registerNotificationRoutes(app: FastifyInstance): void {
  app.get("/v1/me/notification-preferences", async (request) => {
    const viewer = requireAuth(request);
    return getNotificationPreferences(viewer.id);
  });

  app.put("/v1/me/notification-preferences", async (request) => {
    const viewer = requireAuth(request);
    const body = request.body as {
      socialEnabled?: unknown;
      tasksEnabled?: unknown;
      mutedTypes?: unknown;
    };
    const current = await getNotificationPreferences(viewer.id);
    const socialEnabled =
      body.socialEnabled === undefined ? current.socialEnabled : body.socialEnabled;
    const tasksEnabled =
      body.tasksEnabled === undefined ? current.tasksEnabled : body.tasksEnabled;
    if (typeof socialEnabled !== "boolean" || typeof tasksEnabled !== "boolean") {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "通知开关必须为布尔值");
    }
    let mutedTypes: NotificationType[] = current.mutedTypes;
    if (body.mutedTypes !== undefined) {
      if (!Array.isArray(body.mutedTypes) || body.mutedTypes.length > 50) {
        throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "mutedTypes 必须为通知类型数组");
      }
      const deduped: NotificationType[] = [];
      for (const item of body.mutedTypes) {
        if (typeof item !== "string" || !VALID_NOTIFICATION_TYPES.has(item)) {
          throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "mutedTypes 包含无效的通知类型");
        }
        if (!deduped.includes(item as NotificationType)) deduped.push(item as NotificationType);
      }
      mutedTypes = deduped;
    }
    await db.notificationPreference.upsert({
      where: { userId: viewer.id },
      create: {
        userId: viewer.id,
        socialEnabled,
        tasksEnabled,
        mutedTypes: JSON.stringify(mutedTypes),
      },
      update: {
        socialEnabled,
        tasksEnabled,
        mutedTypes: JSON.stringify(mutedTypes),
      },
    });
    await recordAudit(db, {
      actorUserId: viewer.id,
      action: "notification.preferences.update",
      resourceType: "notification_preferences",
      resourceId: viewer.id,
      detail: `social=${socialEnabled};tasks=${tasksEnabled};muted=${mutedTypes.length}`,
    });
    return getNotificationPreferences(viewer.id);
  });

  app.get("/v1/me/notification-channels/webhook", async (request) => {
    const viewer = requireAuth(request);
    return { config: await getWebhookConfig(viewer.id) };
  });

  /** 配置或轮换通知 Webhook；签名密钥仅在创建/轮换时返回一次，服务端加密存储且不回显。 */
  app.put("/v1/me/notification-channels/webhook", async (request) => {
    const viewer = requireAuth(request);
    const body = (request.body ?? {}) as { url?: unknown; enabled?: unknown; rotateSecret?: unknown };
    return updateWebhookConfig(viewer.id, body);
  });

  app.get("/v1/notifications", async (request) => {
    const viewer = requireAuth(request);
    const query = request.query as { unreadOnly?: string; limit?: string };
    const limit = query.limit ? Number.parseInt(query.limit, 10) : 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "limit 必须在 1 到 100 之间");
    }
    const unreadOnly = query.unreadOnly === "true" || query.unreadOnly === "1";
    const [rows, unreadCount] = await Promise.all([
      db.notification.findMany({
        where: { userId: viewer.id, ...(unreadOnly ? { readAt: null } : {}) },
        orderBy: { createdAt: "desc" },
        take: limit,
      }),
      db.notification.count({ where: { userId: viewer.id, readAt: null } }),
    ]);
    return { items: rows.map(toNotificationDTO), unreadCount };
  });

  app.post("/v1/notifications/read-all", async (request) => {
    const viewer = requireAuth(request);
    await db.notification.updateMany({
      where: { userId: viewer.id, readAt: null },
      data: { readAt: new Date() },
    });
    emitToUser(viewer.id, { kind: "notifications.updated" });
    return { ok: true };
  });

  app.post("/v1/notifications/:notificationId/read", async (request) => {
    const viewer = requireAuth(request);
    const params = request.params as { notificationId?: string };
    const notification = await db.notification.findUnique({
      where: { id: params.notificationId ?? "" },
    });
    if (!notification || notification.userId !== viewer.id) {
      throw new AppError(404, ERROR_CODES.NOTIFICATION_NOT_FOUND, "通知不存在");
    }
    if (!notification.readAt) {
      await db.notification.update({
        where: { id: notification.id },
        data: { readAt: new Date() },
      });
      emitToUser(viewer.id, { kind: "notifications.updated" });
    }
    return { ok: true };
  });
}
