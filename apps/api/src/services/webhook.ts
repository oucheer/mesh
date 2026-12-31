import { createCipheriv, createDecipheriv, createHmac, randomBytes, scryptSync } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { Notification, NotificationWebhook } from "@prisma/client";
import {
  ERROR_CODES,
  type WebhookConfigDTO,
  type WebhookUpdateResponse,
} from "@mesh/contracts";
import { db } from "../db.js";
import { AppError } from "../errors.js";
import { env } from "../env.js";
import { recordAudit } from "./audit.js";

const MAX_WEBHOOK_URL_LENGTH = 2048;
const MAX_DELIVERY_ATTEMPTS = 3;
const DELIVERY_TIMEOUT_MS = 5000;
const RETRY_DELAYS_MS = [30_000, 120_000];

function allowPrivateWebhook(): boolean {
  return env.isProduction ? false : process.env.MESH_WEBHOOK_ALLOW_PRIVATE === "true";
}

function encryptionKey(): Buffer {
  return scryptSync(env.jwtSecret, "mesh-webhook-secret-v1", 32);
}

function encryptSecret(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("base64")}.${tag.toString("base64")}.${encrypted.toString("base64")}`;
}

function decryptSecret(stored: string): string {
  const [ivPart, tagPart, dataPart] = stored.split(".");
  if (!ivPart || !tagPart || !dataPart) throw new Error("invalid webhook secret");
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(ivPart, "base64"));
  decipher.setAuthTag(Buffer.from(tagPart, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(dataPart, "base64")), decipher.final()]).toString("utf8");
}

function isPrivateIPv4(address: string): boolean {
  const parts = address.split(".").map((part) => Number.parseInt(part, 10));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateAddress(address: string): boolean {
  const normalized = address.toLowerCase();
  if (isIP(normalized) === 4) return isPrivateIPv4(normalized);
  if (normalized === "::" || normalized === "::1") return true;
  if (normalized.startsWith("fc") || normalized.startsWith("fd")) return true;
  if (normalized.startsWith("fe8") || normalized.startsWith("fe9") || normalized.startsWith("fea") || normalized.startsWith("feb")) {
    return true;
  }
  const mapped = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateIPv4(mapped[1]);
  return false;
}

/** 校验 Webhook URL：仅 https（本地/测试可显式允许 http），拒绝内网/回环/链路本地地址以防 SSRF。 */
export async function validateWebhookUrl(raw: string): Promise<string> {
  const value = raw.trim();
  if (!value || value.length > MAX_WEBHOOK_URL_LENGTH) {
    throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "Webhook URL 必填且不超过 2048 字符");
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "Webhook URL 格式无效");
  }
  const allowPrivate = allowPrivateWebhook();
  if (parsed.protocol !== "https:" && !(allowPrivate && parsed.protocol === "http:")) {
    throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "Webhook URL 必须使用 https");
  }
  if (parsed.username || parsed.password) {
    throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "Webhook URL 不能包含用户名或密码");
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!hostname) {
    throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "Webhook URL 缺少主机名");
  }
  if (!allowPrivate) {
    if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local") || hostname.endsWith(".internal")) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "Webhook URL 不能指向本机或内网主机");
    }
    const literal = isIP(hostname);
    if (literal) {
      if (isPrivateAddress(hostname)) {
        throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "Webhook URL 不能指向内网或保留地址");
      }
    } else {
      let addresses: Array<{ address: string }>;
      try {
        addresses = await lookup(hostname, { all: true, verbatim: true });
      } catch {
        throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "无法解析 Webhook 主机");
      }
      if (addresses.length === 0 || addresses.some((item) => isPrivateAddress(item.address))) {
        throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "Webhook URL 不能解析到内网或保留地址");
      }
    }
  }
  return parsed.toString();
}

export function toWebhookConfigDTO(row: NotificationWebhook | null): WebhookConfigDTO {
  return {
    url: row?.url ?? null,
    enabled: row?.enabled ?? false,
    hasSecret: Boolean(row?.secretCipher),
  };
}

export async function getWebhookConfig(userId: string): Promise<WebhookConfigDTO> {
  const row = await db.notificationWebhook.findUnique({ where: { userId } });
  return toWebhookConfigDTO(row);
}

export async function updateWebhookConfig(
  userId: string,
  input: { url?: unknown; enabled?: unknown; rotateSecret?: unknown },
): Promise<WebhookUpdateResponse> {
  const existing = await db.notificationWebhook.findUnique({ where: { userId } });
  const enabled = input.enabled === undefined ? (existing?.enabled ?? false) : input.enabled;
  if (typeof enabled !== "boolean") {
    throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "enabled 必须为布尔值");
  }
  if (input.rotateSecret !== undefined && typeof input.rotateSecret !== "boolean") {
    throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "rotateSecret 必须为布尔值");
  }
  if (!existing && input.url === undefined && input.rotateSecret === true) {
    throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "尚未配置 Webhook，无法轮换签名密钥");
  }
  if (!existing && input.url === undefined) {
    throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "请先填写 Webhook URL");
  }
  let url = existing?.url ?? "";
  let urlChanged = false;
  if (input.url !== undefined) {
    if (typeof input.url !== "string") {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "url 必须为字符串");
    }
    if (input.url.trim() === "") {
      if (enabled) {
        throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "启用 Webhook 前必须填写 URL");
      }
      // 清空 URL 且禁用：移除配置与签名密钥。
      if (existing) await db.notificationWebhook.delete({ where: { userId } });
      await recordAudit(db, {
        actorUserId: userId,
        action: "notification.webhook.update",
        resourceType: "notification_webhook",
        resourceId: userId,
        detail: "enabled=false;removed=true",
      });
      return { config: toWebhookConfigDTO(null), secret: null };
    }
    const validated = await validateWebhookUrl(input.url);
    urlChanged = validated !== (existing?.url ?? "");
    url = validated;
  }
  if (enabled && !url) {
    throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "启用 Webhook 前必须填写 URL");
  }
  const needSecret = !existing || urlChanged || input.rotateSecret === true;
  const secret = needSecret ? randomBytes(32).toString("base64url") : null;
  const secretCipher = needSecret ? encryptSecret(secret as string) : existing!.secretCipher;
  const row = await db.notificationWebhook.upsert({
    where: { userId },
    create: { userId, url, enabled, secretCipher },
    update: { url, enabled, secretCipher },
  });
  await recordAudit(db, {
    actorUserId: userId,
    action: "notification.webhook.update",
    resourceType: "notification_webhook",
    resourceId: userId,
    detail: `enabled=${enabled};url_changed=${urlChanged};secret_rotated=${needSecret}`,
  });
  return { config: toWebhookConfigDTO(row), secret };
}

function signPayload(secret: string, timestamp: number, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

let processingDeliveries = false;
let deliveryRerunRequested = false;

/** 通知创建后入队 Webhook 投递（不阻塞主流程）。 */
export async function enqueueWebhookDelivery(notification: Notification): Promise<void> {
  const webhook = await db.notificationWebhook.findUnique({ where: { userId: notification.userId } });
  if (!webhook || !webhook.enabled || !webhook.url) return;
  await db.notificationDelivery.create({
    data: {
      notificationId: notification.id,
      userId: notification.userId,
      url: webhook.url,
      status: "pending",
      nextAttemptAt: new Date(),
    },
  });
  setImmediate(() => {
    void processDueWebhookDeliveries().catch(() => undefined);
  });
}

/** 处理到期的 Webhook 投递（含重试）；now 参数供测试/运维手动触发未来时间点。 */
export async function processDueWebhookDeliveries(now: Date = new Date()): Promise<number> {
  if (processingDeliveries) {
    deliveryRerunRequested = true;
    return 0;
  }
  processingDeliveries = true;
  let processed = 0;
  try {
    const due = await db.notificationDelivery.findMany({
      where: { status: "pending", nextAttemptAt: { lte: now } },
      orderBy: { createdAt: "asc" },
      take: 20,
    });
    for (const delivery of due) {
      const claimed = await db.notificationDelivery.updateMany({
        where: { id: delivery.id, status: "pending" },
        data: { updatedAt: new Date() },
      });
      if (claimed.count !== 1) continue;
      await attemptDelivery(delivery);
      processed += 1;
    }
  } finally {
    processingDeliveries = false;
    if (deliveryRerunRequested) {
      deliveryRerunRequested = false;
      setImmediate(() => {
        void processDueWebhookDeliveries().catch(() => undefined);
      });
    }
  }
  return processed;
}

async function attemptDelivery(delivery: {
  id: string;
  notificationId: string;
  userId: string;
  url: string;
  attempts: number;
}): Promise<void> {
  const attempts = delivery.attempts + 1;
  const fail = async (reason: string, statusCode: number | null) => {
    const exhausted = attempts >= MAX_DELIVERY_ATTEMPTS;
    const delay = RETRY_DELAYS_MS[attempts - 1] ?? RETRY_DELAYS_MS[RETRY_DELAYS_MS.length - 1];
    await db.notificationDelivery.update({
      where: { id: delivery.id },
      data: {
        status: exhausted ? "failed" : "pending",
        attempts,
        lastStatusCode: statusCode,
        lastError: reason.slice(0, 200),
        nextAttemptAt: exhausted ? null : new Date(Date.now() + delay),
      },
    }).catch(() => undefined);
  };

  const [notification, webhook] = await Promise.all([
    db.notification.findUnique({ where: { id: delivery.notificationId } }),
    db.notificationWebhook.findUnique({ where: { userId: delivery.userId } }),
  ]);
  if (!notification) {
    await fail("notification_missing", null);
    return;
  }
  if (!webhook || !webhook.enabled || !webhook.url) {
    await fail("webhook_disabled", null);
    return;
  }
  let secret: string;
  try {
    secret = decryptSecret(webhook.secretCipher);
  } catch {
    await fail("webhook_secret_invalid", null);
    return;
  }
  const payload = {
    id: notification.id,
    type: notification.type,
    title: notification.title,
    body: notification.body,
    resourceType: notification.resourceType,
    resourceId: notification.resourceId,
    createdAt: notification.createdAt.toISOString(),
  };
  const body = JSON.stringify(payload);
  const timestamp = Math.floor(Date.now() / 1000);
  try {
    const response = await fetch(webhook.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "MESH-Webhook/1.0",
        "X-Mesh-Event-Id": notification.id,
        "X-Mesh-Timestamp": String(timestamp),
        "X-Mesh-Signature": signPayload(secret, timestamp, body),
      },
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
    });
    if (response.status >= 200 && response.status < 300) {
      await db.notificationDelivery.update({
        where: { id: delivery.id },
        data: {
          status: "delivered",
          attempts,
          lastStatusCode: response.status,
          lastError: null,
          nextAttemptAt: null,
          deliveredAt: new Date(),
        },
      });
      return;
    }
    await fail(`http_${response.status}`, response.status);
  } catch (error) {
    const message = error instanceof Error ? error.message : "delivery_failed";
    await fail(message, null);
  }
}
