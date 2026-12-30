import type { PrismaClient } from "@prisma/client";
import { WebSocket } from "ws";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createTestApp, type TestApp } from "./helpers/test-app.js";
import { authorization, createFriendPair, registerUser, type TestUser } from "./helpers/users.js";

type AgentResponse = { id: string };
type DeviceResponse = { deviceId: string; deviceToken: string };
type GatewaySocket = WebSocket & { deviceId: string };

function gatewayUrl(app: TestApp, token: string): string {
  const address = app.server.address();
  if (!address || typeof address === "string") {
    throw new Error("API 测试服务未监听 TCP 地址");
  }
  return `ws://127.0.0.1:${address.port}/v1/ws/gateway?token=${encodeURIComponent(token)}`;
}

function openGateway(app: TestApp, token: string, deviceId: string): Promise<GatewaySocket> {
  const socket = new WebSocket(gatewayUrl(app, token)) as GatewaySocket;
  socket.deviceId = deviceId;
  return new Promise((resolve, reject) => {
    const fail = (error: Error) => reject(error);
    socket.once("error", fail);
    socket.once("open", () => {
      socket.off("error", fail);
      resolve(socket);
    });
    socket.once("close", (code) => reject(new Error(`连接被关闭：${code}`)));
  });
}

function waitForEvent(socket: WebSocket, kind: string, timeoutMs = 5000): Promise<any> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off("message", listener);
      reject(new Error(`等待 ${kind} 事件超时`));
    }, timeoutMs);
    const listener = (raw: unknown) => {
      try {
        const event = JSON.parse(String(raw));
        if (event.kind === kind) {
          clearTimeout(timer);
          socket.off("message", listener);
          resolve(event);
        }
      } catch {
        // 忽略测试连接上无法解析的帧。
      }
    };
    socket.on("message", listener);
  });
}

function waitForClose(socket: WebSocket, timeoutMs = 5000): Promise<{ code: number; reason: string }> {
  if (socket.readyState === WebSocket.CLOSED) {
    return Promise.resolve({ code: WebSocket.CLOSED, reason: "" });
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("等待连接关闭超时")), timeoutMs);
    socket.once("close", (code, reason) => {
      clearTimeout(timer);
      resolve({ code, reason: reason.toString() });
    });
  });
}

async function pairDevice(app: TestApp, user: TestUser): Promise<DeviceResponse> {
  const pairing = await app.inject({
    method: "POST",
    url: "/v1/devices/pairings",
    headers: authorization(user),
    payload: { deviceName: "测试设备", platform: "test" },
  });
  expect(pairing.statusCode).toBe(201);
  const { pairingCode } = pairing.json() as { pairingCode: string };
  const completed = await app.inject({
    method: "POST",
    url: "/v1/devices/pairings/complete",
    payload: { code: pairingCode, deviceName: "测试设备", platform: "test" },
  });
  expect(completed.statusCode).toBe(201);
  return completed.json() as DeviceResponse;
}

describe("Gateway 设备通道", () => {
  let app: TestApp;
  let db: PrismaClient;
  let cleanup: () => Promise<void>;
  let deliverMessageToAgent: (messageId: string) => Promise<void>;

  beforeAll(async () => {
    const created = await createTestApp();
    app = created.app;
    db = created.db;
    cleanup = created.cleanup;
    await app.listen({ port: 0, host: "127.0.0.1" });
    ({ deliverMessageToAgent } = await import("../src/services/agent-messages.js"));
  });

  afterAll(async () => {
    await cleanup();
  });

  it("TC-009：离线消息排队，重连后补投且 ACK 状态真实更新", async () => {
    const alice = await registerUser(app, "gateway_alice");
    const bob = await registerUser(app, "gateway_bob");
    const { conversationId } = await createFriendPair(app, alice, bob);
    const device = await pairDevice(app, bob);

    const createdAgent = await app.inject({
      method: "POST",
      url: "/v1/agents",
      headers: authorization(bob),
      payload: { displayName: "Bob Device Agent", provider: "echo", deviceId: device.deviceId },
    });
    expect(createdAgent.statusCode).toBe(201);
    const agent = createdAgent.json() as AgentResponse;

    // 通过测试种子切换为设备 Provider，验证 Gateway 通道，而不是走 Echo 进程内回复。
    await db.agent.update({
      where: { id: agent.id },
      data: { provider: "codex" },
    });
    const permission = await app.inject({
      method: "POST",
      url: `/v1/agents/${agent.id}/permissions`,
      headers: authorization(bob),
      payload: { userId: alice.id, allowedTypes: ["text"] },
    });
    expect(permission.statusCode).toBe(201);

    const message = await db.message.create({
      data: {
        conversationId,
        sequence: 1,
        senderUserId: alice.id,
        recipientUserId: bob.id,
        targetAgentId: agent.id,
        type: "text",
        body: "offline hello",
        clientMessageId: "gateway-offline-1",
        deliveryState: "accepted",
      },
    });
    await deliverMessageToAgent(message.id);
    expect((await db.message.findUnique({ where: { id: message.id } }))?.deliveryState).toBe("queued");

    const socket = await openGateway(app, device.deviceToken, device.deviceId);
    const ready = await waitForEvent(socket, "ready");
    expect(ready.deviceId).toBe(device.deviceId);
    expect(ready.pendingMessageIds).toContain(message.id);

    const delivered = await waitForEvent(socket, "deliver");
    expect(delivered.messageId).toBe(message.id);
    expect(delivered.conversationId).toBe(conversationId);
    expect(delivered.body).toBe("offline hello");
    expect(delivered.clientMessageId).toBe("gateway-offline-1");

    socket.send(JSON.stringify({
      kind: "ack",
      messageId: message.id,
      state: "delivered_to_gateway",
    }));
    await vi.waitFor(async () => {
      const row = await db.message.findUniqueOrThrow({ where: { id: message.id } });
      expect(row.deliveryState).toBe("delivered_to_gateway");
    });

    socket.send(JSON.stringify({
      kind: "agent_reply",
      messageId: message.id,
      conversationId,
      agentId: agent.id,
      body: "gateway reply",
    }));
    await vi.waitFor(async () => {
      const reply = await db.message.findFirst({
        where: { conversationId, type: "agent_reply", correlationId: message.id },
      });
      expect(reply?.body).toBe("gateway reply");
      expect(reply?.senderUserId).toBe(bob.id);
    });

    await socket.close();
    await waitForClose(socket);
  });

  it("TC-013：设备解绑后旧连接关闭且旧凭证无法重连", async () => {
    const owner = await registerUser(app, "gateway_owner");
    const device = await pairDevice(app, owner);
    const socket = await openGateway(app, device.deviceToken, device.deviceId);

    const revoked = await app.inject({
      method: "DELETE",
      url: `/v1/devices/${device.deviceId}`,
      headers: authorization(owner),
    });
    expect(revoked.statusCode).toBe(200);
    const closed = await waitForClose(socket);
    expect(closed.code).toBe(1008);

    const retry = new WebSocket(gatewayUrl(app, device.deviceToken));
    const retryClosed = await waitForClose(retry);
    expect(retryClosed.code).toBe(1008);
  });
});
