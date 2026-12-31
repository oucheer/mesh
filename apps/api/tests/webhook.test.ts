import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import type { PrismaClient } from "@prisma/client";
import { createTestApp } from "./helpers/test-app.js";
import { authorization, registerUser, type TestUser } from "./helpers/users.js";

let app: FastifyInstance;
let db: PrismaClient;
let cleanup: () => Promise<void>;
let server: Server;
let hookUrl: string;
const requests: Array<{ method: string; url: string; headers: Record<string, string | string[] | undefined>; body: string }> = [];
const statusQueue: number[] = [];

async function waitUntil(check: () => Promise<boolean> | boolean, timeoutMs = 5000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function sendFriendRequest(from: TestUser, to: TestUser) {
  const response = await app.inject({
    method: "POST",
    url: "/v1/friend-requests",
    headers: authorization(from),
    payload: { handle: to.handle },
  });
  expect(response.statusCode).toBe(201);
}

beforeAll(async () => {
  const created = await createTestApp();
  app = created.app;
  db = created.db;
  cleanup = created.cleanup;
  process.env.MESH_WEBHOOK_ALLOW_PRIVATE = "true";
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk.toString("utf8"); });
    req.on("end", () => {
      requests.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
      const status = statusQueue.shift() ?? 204;
      res.statusCode = status;
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  hookUrl = `http://127.0.0.1:${address.port}/hook`;
});

afterAll(async () => {
  delete process.env.MESH_WEBHOOK_ALLOW_PRIVATE;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await cleanup();
});

describe("通知 Webhook 渠道、SSRF 校验与签名投递重试", () => {
  it("TC-033：配置校验、SSRF 防护与密钥仅返回一次", async () => {
    const owner = await registerUser(app, "wh_ssrf");
    // 未配置时轮换密钥被拒绝
    const noConfig = await app.inject({
      method: "PUT",
      url: "/v1/me/notification-channels/webhook",
      headers: authorization(owner),
      payload: { rotateSecret: true },
    });
    expect(noConfig.statusCode).toBe(400);
    // 生产/默认模式：要求 https 且拒绝内网/保留地址与凭据
    process.env.MESH_WEBHOOK_ALLOW_PRIVATE = "false";
    for (const url of [
      "http://127.0.0.1:9/hook",
      "https://127.0.0.1/hook",
      "https://localhost/hook",
      "https://10.0.0.5/hook",
      "https://169.254.169.254/latest/meta-data",
      "ftp://example.com/hook",
      "https://user:pass@example.com/hook",
      "not-a-url",
    ]) {
      const response = await app.inject({
        method: "PUT",
        url: "/v1/me/notification-channels/webhook",
        headers: authorization(owner),
        payload: { url, enabled: true },
      });
      expect(response.statusCode, url).toBe(400);
    }
    process.env.MESH_WEBHOOK_ALLOW_PRIVATE = "true";
    const invalidEnable = await app.inject({
      method: "PUT",
      url: "/v1/me/notification-channels/webhook",
      headers: authorization(owner),
      payload: { enabled: true },
    });
    expect(invalidEnable.statusCode).toBe(400);
  });

  it("TC-034：启用后投递带 HMAC 签名的通知；偏好静音时不投递", async () => {
    const owner = await registerUser(app, "wh_owner");
    const sender1 = await registerUser(app, "wh_sender1");
    const sender2 = await registerUser(app, "wh_sender2");
    const configure = await app.inject({
      method: "PUT",
      url: "/v1/me/notification-channels/webhook",
      headers: authorization(owner),
      payload: { url: hookUrl, enabled: true },
    });
    expect(configure.statusCode).toBe(200);
    const configured = configure.json() as {
      config: { url: string; enabled: boolean; hasSecret: boolean };
      secret: string | null;
    };
    expect(configured.config).toMatchObject({ url: hookUrl, enabled: true, hasSecret: true });
    expect(typeof configured.secret).toBe("string");
    expect((configured.secret as string).length).toBeGreaterThanOrEqual(32);
    const secret = configured.secret as string;
    // GET 不返回密钥；审计不记录密钥
    const fetched = await app.inject({
      method: "GET",
      url: "/v1/me/notification-channels/webhook",
      headers: authorization(owner),
    });
    expect(fetched.statusCode).toBe(200);
    expect(fetched.body).not.toContain(secret);
    const prefs = await app.inject({
      method: "GET",
      url: "/v1/me/notification-preferences",
      headers: authorization(owner),
    });
    expect((prefs.json() as { channels: { webhook: boolean } }).channels.webhook).toBe(true);
    const webhookAudit = await db.auditEvent.findFirst({
      where: { actorUserId: owner.id, action: "notification.webhook.update" },
    });
    expect(webhookAudit).toBeTruthy();
    expect(webhookAudit?.detail ?? "").not.toContain(secret);
    expect(webhookAudit?.detail ?? "").not.toContain(hookUrl);

    const before = requests.length;
    await sendFriendRequest(sender1, owner);
    await waitUntil(() => requests.length > before, 5000, "webhook delivery");
    const request = requests[before];
    expect(request.method).toBe("POST");
    expect(request.url).toBe("/hook");
    const payload = JSON.parse(request.body) as {
      id: string;
      type: string;
      title: string;
      createdAt: string;
    };
    expect(payload.type).toBe("friend_request");
    const timestamp = request.headers["x-mesh-timestamp"] as string;
    expect(timestamp).toMatch(/^\d{10}$/);
    expect(request.headers["x-mesh-event-id"]).toBe(payload.id);
    const expectedSignature = `sha256=${createHmac("sha256", secret).update(`${timestamp}.${request.body}`).digest("hex")}`;
    expect(request.headers["x-mesh-signature"]).toBe(expectedSignature);
    await waitUntil(async () => {
      const delivery = await db.notificationDelivery.findFirst({ where: { notificationId: payload.id } });
      return delivery?.status === "delivered";
    }, 5000, "delivery marked delivered");
    const delivery = await db.notificationDelivery.findFirst({ where: { notificationId: payload.id } });
    expect(delivery).toMatchObject({ status: "delivered", attempts: 1, lastStatusCode: 204 });

    // 静音 friend_request 后：站内与 Webhook 都不产生
    const mute = await app.inject({
      method: "PUT",
      url: "/v1/me/notification-preferences",
      headers: authorization(owner),
      payload: { mutedTypes: ["friend_request"] },
    });
    expect(mute.statusCode).toBe(200);
    const notificationCount = await db.notification.count({ where: { userId: owner.id } });
    const requestsAfterMute = requests.length;
    await sendFriendRequest(sender2, owner);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(requests.length).toBe(requestsAfterMute);
    expect(await db.notification.count({ where: { userId: owner.id } })).toBe(notificationCount);
    await app.inject({
      method: "PUT",
      url: "/v1/me/notification-preferences",
      headers: authorization(owner),
      payload: { mutedTypes: [] },
    });
  });

  it("TC-035：投递失败最多重试 3 次；轮换密钥生效；禁用后停止投递", async () => {
    const owner = await registerUser(app, "wh_retry");
    const senderA = await registerUser(app, "wh_retry_a");
    const senderB = await registerUser(app, "wh_retry_b");
    const senderC = await registerUser(app, "wh_retry_c");
    const configure = await app.inject({
      method: "PUT",
      url: "/v1/me/notification-channels/webhook",
      headers: authorization(owner),
      payload: { url: hookUrl, enabled: true },
    });
    expect(configure.statusCode).toBe(200);
    const firstSecret = (configure.json() as { secret: string }).secret;

    statusQueue.push(500, 500, 204);
    const before = requests.length;
    await sendFriendRequest(senderA, owner);
    await waitUntil(() => requests.length === before + 1, 5000, "first failed attempt");
    await waitUntil(async () => {
      const delivery = await db.notificationDelivery.findFirst({ where: { userId: owner.id }, orderBy: { createdAt: "desc" } });
      return delivery?.attempts === 1 && delivery.status === "pending";
    }, 5000, "pending after first failure");

    // 模拟时间推进：第二次仍失败，第三次成功
    const { processDueWebhookDeliveries } = await import("../src/services/webhook.js");
    await processDueWebhookDeliveries(new Date(Date.now() + 60_000));
    expect(requests.length).toBe(before + 2);
    await processDueWebhookDeliveries(new Date(Date.now() + 10 * 60_000));
    expect(requests.length).toBe(before + 3);
    const delivered = await db.notificationDelivery.findFirst({ where: { userId: owner.id }, orderBy: { createdAt: "desc" } });
    expect(delivered).toMatchObject({ status: "delivered", attempts: 3, lastStatusCode: 204 });

    // 轮换密钥后新投递使用新密钥签名
    const rotate = await app.inject({
      method: "PUT",
      url: "/v1/me/notification-channels/webhook",
      headers: authorization(owner),
      payload: { rotateSecret: true },
    });
    expect(rotate.statusCode).toBe(200);
    const newSecret = (rotate.json() as { secret: string }).secret;
    expect(newSecret).not.toBe(firstSecret);
    const beforeNew = requests.length;
    await sendFriendRequest(senderB, owner);
    await waitUntil(() => requests.length > beforeNew, 5000, "delivery after rotation");
    const rotatedRequest = requests[beforeNew];
    const ts = rotatedRequest.headers["x-mesh-timestamp"] as string;
    const newSig = `sha256=${createHmac("sha256", newSecret).update(`${ts}.${rotatedRequest.body}`).digest("hex")}`;
    const oldSig = `sha256=${createHmac("sha256", firstSecret).update(`${ts}.${rotatedRequest.body}`).digest("hex")}`;
    expect(rotatedRequest.headers["x-mesh-signature"]).toBe(newSig);
    expect(rotatedRequest.headers["x-mesh-signature"]).not.toBe(oldSig);

    // 禁用后偏好渠道为 false 且不再投递
    const disable = await app.inject({
      method: "PUT",
      url: "/v1/me/notification-channels/webhook",
      headers: authorization(owner),
      payload: { enabled: false },
    });
    expect(disable.statusCode).toBe(200);
    expect((disable.json() as { config: { enabled: boolean } }).config.enabled).toBe(false);
    const prefs = await app.inject({
      method: "GET",
      url: "/v1/me/notification-preferences",
      headers: authorization(owner),
    });
    expect((prefs.json() as { channels: { webhook: boolean } }).channels.webhook).toBe(false);
    const beforeDisabled = requests.length;
    await sendFriendRequest(senderC, owner);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(requests.length).toBe(beforeDisabled);
  });
});
