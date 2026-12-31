import {
  NOTIFICATION_TYPES,
  type NotificationDTO,
  type NotificationPreferencesDTO,
  type NotificationType,
} from "@mesh/contracts";
import { db } from "../db.js";
import { emitToUser } from "./realtime.js";
import { enqueueWebhookDelivery } from "./webhook.js";

type NotificationRow = {
  id: string;
  type: string;
  title: string;
  body: string | null;
  resourceType: string | null;
  resourceId: string | null;
  readAt: Date | null;
  createdAt: Date;
};

export function toNotificationDTO(row: NotificationRow): NotificationDTO {
  return {
    id: row.id,
    type: row.type,
    title: row.title,
    body: row.body,
    resourceType: row.resourceType,
    resourceId: row.resourceId,
    readAt: row.readAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

const VALID_NOTIFICATION_TYPES = new Set<string>(NOTIFICATION_TYPES);

function isTaskNotification(type: string): boolean {
  return type.startsWith("task_");
}

export async function getNotificationPreferences(userId: string): Promise<NotificationPreferencesDTO> {
  const [row, webhook] = await Promise.all([
    db.notificationPreference.findUnique({ where: { userId } }),
    db.notificationWebhook.findUnique({ where: { userId }, select: { enabled: true, url: true } }),
  ]);
  let mutedTypes: NotificationType[] = [];
  if (row) {
    try {
      const parsed = JSON.parse(row.mutedTypes) as unknown;
      if (Array.isArray(parsed)) {
        mutedTypes = parsed.filter(
          (item): item is NotificationType => typeof item === "string" && VALID_NOTIFICATION_TYPES.has(item),
        );
      }
    } catch {
      mutedTypes = [];
    }
  }
  return {
    socialEnabled: row?.socialEnabled ?? true,
    tasksEnabled: row?.tasksEnabled ?? true,
    mutedTypes,
    channels: {
      inApp: true,
      desktop: false,
      email: false,
      push: false,
      webhook: Boolean(webhook?.enabled && webhook.url),
    },
  };
}

/** 按用户偏好判断某类通知是否应写入；站内通知为首要渠道，其余渠道尚未开放。 */
export function isNotificationEnabled(
  preferences: NotificationPreferencesDTO,
  type: string,
): boolean {
  const categoryEnabled = isTaskNotification(type)
    ? preferences.tasksEnabled
    : preferences.socialEnabled;
  if (!categoryEnabled) return false;
  return !preferences.mutedTypes.includes(type as NotificationType);
}

export async function createNotification(input: {
  userId: string;
  type: string;
  title: string;
  body?: string | null;
  resourceType?: string | null;
  resourceId?: string | null;
}): Promise<void> {
  const preferences = await getNotificationPreferences(input.userId);
  if (!isNotificationEnabled(preferences, input.type)) return;
  const notification = await db.notification.create({
    data: {
      userId: input.userId,
      type: input.type,
      title: input.title.slice(0, 120),
      body: input.body?.slice(0, 500) ?? null,
      resourceType: input.resourceType ?? null,
      resourceId: input.resourceId ?? null,
    },
  });
  emitToUser(input.userId, { kind: "notifications.updated" });
  if (preferences.channels.webhook) {
    await enqueueWebhookDelivery(notification).catch(() => {
      // Webhook 入队失败不影响站内通知；投递记录保留重试能力。
    });
  }
}
