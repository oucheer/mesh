import type { PrismaClient } from "@prisma/client";
import { WebSocket } from "ws";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createTestApp, type TestApp } from "./helpers/test-app.js";
import { authorization, createFriendPair, registerUser, type TestUser } from "./helpers/users.js";

type DeviceResponse = { deviceId: string; deviceToken: string };
type AgentResponse = { id: string };
type TaskDTO = {
  id: string;
  status: string;
  messageId: string;
  resultBody: string | null;
  errorCode: string | null;
  approval: { decision: string | null; expiresAt: string } | null;
};
type TaskDetailResponse = {
  task: TaskDTO;
  events: { type: string }[];
};

function gatewayUrl(app: TestApp, token: string): string {
  const address = app.server.address();
  if (!address || typeof address === "string") throw new Error("API 测试服务未监听 TCP 地址");
  return `ws://127.0.0.1:${address.port}/v1/ws/gateway?token=${encodeURIComponent(token)}`;
}

function openGateway(app: TestApp, token: string): Promise<WebSocket> {
  const socket = new WebSocket(gatewayUrl(app, token));
  return new Promise((resolve, reject) => {
    socket.once("error", reject);
    socket.once("open", () => resolve(socket));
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
        // 忽略无法解析的帧。
      }
    };
    socket.on("message", listener);
  });
}

function collectEvents(socket: WebSocket): any[] {
  const events: any[] = [];
  socket.on("message", (raw: unknown) => {
    try {
      events.push(JSON.parse(String(raw)));
    } catch {
      // 忽略无法解析的帧。
    }
  });
  return events;
}

async function pairDevice(app: TestApp, user: TestUser): Promise<DeviceResponse> {
  const pairing = await app.inject({
    method: "POST",
    url: "/v1/devices/pairings",
    headers: authorization(user),
    payload: { deviceName: "任务测试设备", platform: "test" },
  });
  expect(pairing.statusCode).toBe(201);
  const { pairingCode } = pairing.json() as { pairingCode: string };
  const completed = await app.inject({
    method: "POST",
    url: "/v1/devices/pairings/complete",
    payload: { code: pairingCode, deviceName: "任务测试设备", platform: "test" },
  });
  expect(completed.statusCode).toBe(201);
  return completed.json() as DeviceResponse;
}

describe("任务请求与人工审批", () => {
  let app: TestApp;
  let db: PrismaClient;
  let cleanup: () => Promise<void>;
  let alice: TestUser;
  let bob: TestUser;
  let carol: TestUser;
  let conversationId: string;
  let device: DeviceResponse;
  let agent: AgentResponse;
  let gateway: WebSocket;
  let gatewayEvents: any[];

  beforeAll(async () => {
    const created = await createTestApp();
    app = created.app;
    db = created.db;
    cleanup = created.cleanup;
    await app.listen({ port: 0, host: "127.0.0.1" });

    alice = await registerUser(app, "task_alice");
    bob = await registerUser(app, "task_bob");
    carol = await registerUser(app, "task_carol");
    ({ conversationId } = await createFriendPair(app, alice, bob));
    device = await pairDevice(app, bob);

    const createdAgent = await app.inject({
      method: "POST",
      url: "/v1/agents",
      headers: authorization(bob),
      payload: { displayName: "Bob Task Agent", provider: "local-task-agent", deviceId: device.deviceId },
    });
    expect(createdAgent.statusCode).toBe(201);
    agent = createdAgent.json() as AgentResponse;

    const granted = await app.inject({
      method: "POST",
      url: `/v1/agents/${agent.id}/permissions`,
      headers: authorization(bob),
      payload: { userId: alice.id, allowedTypes: ["text", "task_request"] },
    });
    expect(granted.statusCode).toBe(201);

    gateway = await openGateway(app, device.deviceToken);
    await waitForEvent(gateway, "ready");
    gatewayEvents = collectEvents(gateway);
  });

  afterAll(async () => {
    gateway?.close();
    await cleanup();
  });

  async function createTask(
    requester: TestUser,
    clientMessageId: string,
    overrides: Record<string, unknown> = {},
  ) {
    return app.inject({
      method: "POST",
      url: "/v1/tasks",
      headers: authorization(requester),
      payload: {
        conversationId,
        targetAgentId: agent.id,
        goal: "整理今天的待办事项",
        clientMessageId,
        scope: { tools: ["read_files"], allowedPaths: ["D:/notes"], timeoutSeconds: 30 },
        ...overrides,
      },
    });
  }

  it("TC-011：任务请求创建后等待审批，未批准前不会投递执行", async () => {
    const sent = await createTask(alice, "task-approval-flow");
    expect(sent.statusCode).toBe(201);
    const body = sent.json() as { task: TaskDTO; duplicate: boolean };
    expect(body.duplicate).toBe(false);
    expect(body.task.status).toBe("awaiting_approval");
    expect(body.task.approval?.decision).toBeNull();

    // 未批准前 Gateway 不应收到 deliver_task
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(gatewayEvents.some((event) => event.kind === "deliver_task")).toBe(false);

    // 请求方不能自行审批
    const selfApprove = await app.inject({
      method: "POST",
      url: `/v1/tasks/${body.task.id}/approval`,
      headers: authorization(alice),
      payload: { decision: "approve" },
    });
    expect(selfApprove.statusCode).toBe(404);

    // 无关用户不能查看或审批（IDOR）
    const idor = await app.inject({
      method: "GET",
      url: `/v1/tasks/${body.task.id}`,
      headers: authorization(carol),
    });
    expect(idor.statusCode).toBe(404);

    // Gateway 也不能在审批前推进任务
    gateway.send(JSON.stringify({
      kind: "task_update",
      taskId: body.task.id,
      agentId: agent.id,
      state: "processing",
    }));
    // 等待网关事件被处理（并行跑测试时固定 150ms 可能不足，改为轮询审计记录）
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const denied = await db.auditEvent.count({ where: { action: "task.update", decision: "deny", resourceId: body.task.id } });
      if (denied > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect((await db.task.findUniqueOrThrow({ where: { id: body.task.id } })).status).toBe("awaiting_approval");
    expect(await db.auditEvent.count({ where: { action: "task.update", decision: "deny", resourceId: body.task.id } })).toBeGreaterThan(0);

    // 所有者批准
    const deliveredPromise = waitForEvent(gateway, "deliver_task");
    const approved = await app.inject({
      method: "POST",
      url: `/v1/tasks/${body.task.id}/approval`,
      headers: authorization(bob),
      payload: { decision: "approve", note: "只读目录允许" },
    });
    expect(approved.statusCode).toBe(200);
    const approvedTask = (approved.json() as { task: TaskDTO }).task;
    expect(approvedTask.approval?.decision).toBe("approved");
    expect(["queued", "processing"]).toContain(approvedTask.status);

    const delivered = await deliveredPromise;
    expect(delivered.taskId).toBe(body.task.id);
    expect(delivered.agentId).toBe(agent.id);
    expect(delivered.goal).toBe("整理今天的待办事项");
    expect(delivered.scope).toEqual({ tools: ["read_files"], allowedPaths: ["D:/notes"], timeoutSeconds: 30 });

    // Gateway 上报处理中与完成
    gateway.send(JSON.stringify({
      kind: "task_update",
      taskId: body.task.id,
      agentId: agent.id,
      state: "processing",
    }));
    await vi.waitFor(async () => {
      expect((await db.task.findUniqueOrThrow({ where: { id: body.task.id } })).status).toBe("processing");
    });
    gateway.send(JSON.stringify({
      kind: "task_update",
      taskId: body.task.id,
      agentId: agent.id,
      state: "completed",
      resultBody: "已整理 3 条待办",
    }));
    await vi.waitFor(async () => {
      const row = await db.task.findUniqueOrThrow({ where: { id: body.task.id } });
      expect(row.status).toBe("completed");
      expect(row.resultBody).toBe("已整理 3 条待办");
      const updateMessage = await db.message.findFirst({
        where: { conversationId, correlationId: body.task.id, type: "task_update" },
      });
      expect(updateMessage?.body).toContain("已整理 3 条待办");
      const original = await db.message.findUniqueOrThrow({ where: { id: body.task.messageId } });
      expect(original.deliveryState).toBe("completed");
      expect(await db.notification.count({
        where: { userId: alice.id, type: "task_completed", resourceId: body.task.id },
      })).toBe(1);
    });

    const detail = await app.inject({
      method: "GET",
      url: `/v1/tasks/${body.task.id}`,
      headers: authorization(alice),
    });
    expect(detail.statusCode).toBe(200);
    const detailBody = detail.json() as TaskDetailResponse;
    expect(detailBody.events.map((event) => event.type)).toEqual(
      expect.arrayContaining(["requested", "approved", "processing", "completed"]),
    );

    const messages = await db.message.findMany({
      where: { conversationId, correlationId: body.task.id },
      orderBy: { sequence: "asc" },
    });
    expect(messages.some((message) => message.type === "task_update" && message.body.includes("已整理 3 条待办"))).toBe(true);

    // 创建者收到审批相关站内通知
    const notifications = await app.inject({
      method: "GET",
      url: "/v1/notifications",
      headers: authorization(alice),
    });
    expect(notifications.statusCode).toBe(200);
    expect((notifications.json() as { items: { type: string }[] }).items.map((item) => item.type)).toEqual(
      expect.arrayContaining(["task_approved", "task_completed"]),
    );
  });

  it("拒绝任务后状态为 rejected 且不会投递 Gateway", async () => {
    const sent = await createTask(alice, "task-deny-flow", { goal: "读取密钥文件" });
    expect(sent.statusCode).toBe(201);
    const task = (sent.json() as { task: TaskDTO }).task;
    gatewayEvents.length = 0;
    const denied = await app.inject({
      method: "POST",
      url: `/v1/tasks/${task.id}/approval`,
      headers: authorization(bob),
      payload: { decision: "deny", note: "超出授权范围" },
    });
    expect(denied.statusCode).toBe(200);
    const deniedTask = (denied.json() as { task: TaskDTO }).task;
    expect(deniedTask.status).toBe("rejected");
    expect(deniedTask.approval?.decision).toBe("denied");
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(gatewayEvents.some((event) => event.kind === "deliver_task")).toBe(false);
    const original = await db.message.findUniqueOrThrow({ where: { id: task.messageId } });
    expect(original.deliveryState).toBe("rejected");
  });

  it("TC-016：任务取消后状态准确且后续取消被拒绝", async () => {
    const sent = await createTask(alice, "task-cancel-flow");
    const task = (sent.json() as { task: TaskDTO }).task;
    const deliveredPromise = waitForEvent(gateway, "deliver_task");
    await app.inject({
      method: "POST",
      url: `/v1/tasks/${task.id}/approval`,
      headers: authorization(bob),
      payload: { decision: "approve" },
    });
    await deliveredPromise;
    gateway.send(JSON.stringify({
      kind: "task_update",
      taskId: task.id,
      agentId: agent.id,
      state: "processing",
    }));
    await vi.waitFor(async () => {
      expect((await db.task.findUniqueOrThrow({ where: { id: task.id } })).status).toBe("processing");
    });

    const cancelPromise = waitForEvent(gateway, "cancel_task");
    const cancelled = await app.inject({
      method: "POST",
      url: `/v1/tasks/${task.id}/cancel`,
      headers: authorization(alice),
    });
    expect(cancelled.statusCode).toBe(200);
    expect((cancelled.json() as { task: TaskDTO }).task.status).toBe("cancelled");
    expect((await cancelPromise).taskId).toBe(task.id);

    const original = await db.message.findUniqueOrThrow({ where: { id: task.messageId } });
    expect(original.deliveryState).toBe("cancelled");

    const again = await app.inject({
      method: "POST",
      url: `/v1/tasks/${task.id}/cancel`,
      headers: authorization(alice),
    });
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({ error_code: "TASK_NOT_CANCELLABLE" });

    // 取消后的迟到 Gateway 完成事件不应覆盖终态
    gateway.send(JSON.stringify({
      kind: "task_update",
      taskId: task.id,
      agentId: agent.id,
      state: "completed",
      resultBody: "late success",
    }));
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect((await db.task.findUniqueOrThrow({ where: { id: task.id } })).status).toBe("cancelled");
  });

  it("同一 clientMessageId 幂等返回原任务", async () => {
    const first = await createTask(alice, "task-idempotent");
    expect(first.statusCode).toBe(201);
    const retry = await createTask(alice, "task-idempotent");
    expect(retry.statusCode).toBe(200);
    const firstTask = (first.json() as { task: TaskDTO }).task;
    const retryBody = retry.json() as { task: TaskDTO; duplicate: boolean };
    expect(retryBody.duplicate).toBe(true);
    expect(retryBody.task.id).toBe(firstTask.id);
    expect(await db.task.count({ where: { message: { clientMessageId: "task-idempotent" } } })).toBe(1);
  });

  it("未授权 task_request 能力时拒绝创建任务；撤销分享后任务被取消", async () => {
    const bob2 = await registerUser(app, "task_bob2");
    const alice2 = await registerUser(app, "task_alice2");
    const { conversationId: conv2 } = await createFriendPair(app, alice2, bob2);
    const agentResp = await app.inject({
      method: "POST",
      url: "/v1/agents",
      headers: authorization(bob2),
      payload: { displayName: "Text Only Agent", provider: "echo" },
    });
    const textOnlyAgent = agentResp.json() as AgentResponse;
    const granted = await app.inject({
      method: "POST",
      url: `/v1/agents/${textOnlyAgent.id}/permissions`,
      headers: authorization(bob2),
      payload: { userId: alice2.id, allowedTypes: ["text"] },
    });
    expect(granted.statusCode).toBe(201);
    const permissionId = (granted.json() as { id: string }).id;

    const denied = await app.inject({
      method: "POST",
      url: "/v1/tasks",
      headers: authorization(alice2),
      payload: {
        conversationId: conv2,
        targetAgentId: textOnlyAgent.id,
        goal: "执行命令",
        clientMessageId: "task-no-capability",
        scope: { tools: [], allowedPaths: [], timeoutSeconds: 30 },
      },
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toMatchObject({ error_code: "MESSAGE_TYPE_NOT_ALLOWED" });

    // 授予任务能力：Echo 演示 Adapter 批准后明确说明未执行本地工具
    const grantedTask = await app.inject({
      method: "POST",
      url: `/v1/agents/${textOnlyAgent.id}/permissions`,
      headers: authorization(bob2),
      payload: { userId: alice2.id, allowedTypes: ["text", "task_request"] },
    });
    expect(grantedTask.statusCode).toBe(201);
    const created = await app.inject({
      method: "POST",
      url: "/v1/tasks",
      headers: authorization(alice2),
      payload: {
        conversationId: conv2,
        targetAgentId: textOnlyAgent.id,
        goal: "回显测试",
        clientMessageId: "task-echo-demo",
        scope: { tools: [], allowedPaths: [], timeoutSeconds: 30 },
      },
    });
    expect(created.statusCode).toBe(201);
    const echoTask = (created.json() as { task: TaskDTO }).task;
    const approved = await app.inject({
      method: "POST",
      url: `/v1/tasks/${echoTask.id}/approval`,
      headers: authorization(bob2),
      payload: { decision: "approve" },
    });
    expect(approved.statusCode).toBe(200);
    const echoDone = (approved.json() as { task: TaskDTO }).task;
    expect(echoDone.status).toBe("completed");
    expect(echoDone.resultBody).toContain("未执行任何本地工具");

    // 撤销分享后，新的任务请求被拒绝；未审批任务被取消
    const pending = await app.inject({
      method: "POST",
      url: "/v1/tasks",
      headers: authorization(alice2),
      payload: {
        conversationId: conv2,
        targetAgentId: textOnlyAgent.id,
        goal: "待审批任务",
        clientMessageId: "task-before-revoke",
        scope: { tools: [], allowedPaths: [], timeoutSeconds: 30 },
      },
    });
    expect(pending.statusCode).toBe(201);
    const pendingTask = (pending.json() as { task: TaskDTO }).task;
    const revoke = await app.inject({
      method: "DELETE",
      url: `/v1/agents/${textOnlyAgent.id}/permissions/${permissionId}`,
      headers: authorization(bob2),
    });
    expect(revoke.statusCode).toBe(200);
    expect((await db.task.findUniqueOrThrow({ where: { id: pendingTask.id } })).status).toBe("cancelled");
    const afterRevoke = await app.inject({
      method: "POST",
      url: "/v1/tasks",
      headers: authorization(alice2),
      payload: {
        conversationId: conv2,
        targetAgentId: textOnlyAgent.id,
        goal: "撤销后任务",
        clientMessageId: "task-after-revoke",
        scope: { tools: [], allowedPaths: [], timeoutSeconds: 30 },
      },
    });
    expect(afterRevoke.statusCode).toBe(403);
  });

  it("审批超时后任务过期且不可再审批", async () => {
    const sent = await createTask(alice, "task-expiry-flow");
    const task = (sent.json() as { task: TaskDTO }).task;
    const past = new Date(Date.now() - 1000);
    await db.task.update({ where: { id: task.id }, data: { expiresAt: past } });
    await db.taskApproval.update({ where: { taskId: task.id }, data: { expiresAt: past } });
    const detail = await app.inject({
      method: "GET",
      url: `/v1/tasks/${task.id}`,
      headers: authorization(alice),
    });
    expect(detail.statusCode).toBe(200);
    const expiredTask = (detail.json() as TaskDetailResponse).task;
    expect(expiredTask.status).toBe("expired");
    const approve = await app.inject({
      method: "POST",
      url: `/v1/tasks/${task.id}/approval`,
      headers: authorization(bob),
      payload: { decision: "approve" },
    });
    expect(approve.statusCode).toBe(410);
    expect(approve.json()).toMatchObject({ error_code: "TASK_EXPIRED" });
    expect((await db.message.findUniqueOrThrow({ where: { id: task.messageId } })).deliveryState).toBe("expired");
  });

  it("任务范围校验：拒绝非法工具与目录穿越", async () => {
    const badTool = await createTask(alice, "task-bad-tool", {
      scope: { tools: ["rm_rf"], allowedPaths: [], timeoutSeconds: 30 },
    });
    expect(badTool.statusCode).toBe(400);
    const badPath = await createTask(alice, "task-bad-path", {
      scope: { tools: ["read_files"], allowedPaths: ["../secrets"], timeoutSeconds: 30 },
    });
    expect(badPath.statusCode).toBe(400);
    const missingPath = await createTask(alice, "task-no-path", {
      scope: { tools: ["read_files"], allowedPaths: [], timeoutSeconds: 30 },
    });
    expect(missingPath.statusCode).toBe(400);
  });

  it("列表仅返回与当前用户相关的任务", async () => {
    const aliceList = await app.inject({
      method: "GET",
      url: "/v1/tasks",
      headers: authorization(alice),
    });
    expect(aliceList.statusCode).toBe(200);
    expect(Array.isArray(aliceList.json())).toBe(true);
    const carolList = await app.inject({
      method: "GET",
      url: "/v1/tasks",
      headers: authorization(carol),
    });
    expect(carolList.statusCode).toBe(200);
    expect(carolList.json()).toEqual([]);
  });
});
