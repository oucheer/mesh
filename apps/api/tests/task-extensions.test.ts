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
  attemptNumber: number;
  retryOfTaskId: string | null;
  resultBody: string | null;
  errorCode: string | null;
  artifacts: { id: string; fileName: string; mimeType: string; sizeBytes: number }[];
  approval: { decision: string | null } | null;
};
type TaskDetailResponse = { task: TaskDTO; events: { type: string; detail: string | null }[] };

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

async function pairDevice(app: TestApp, user: TestUser, name = "测试设备"): Promise<DeviceResponse> {
  const pairing = await app.inject({
    method: "POST",
    url: "/v1/devices/pairings",
    headers: authorization(user),
    payload: { deviceName: name, platform: "test" },
  });
  expect(pairing.statusCode).toBe(201);
  const { pairingCode } = pairing.json() as { pairingCode: string };
  const completed = await app.inject({
    method: "POST",
    url: "/v1/devices/pairings/complete",
    payload: { code: pairingCode, deviceName: name, platform: "test" },
  });
  expect(completed.statusCode).toBe(201);
  return completed.json() as DeviceResponse;
}

describe("任务重试新 attempt 与任务产物", () => {
  let app: TestApp;
  let db: PrismaClient;
  let cleanup: () => Promise<void>;
  let alice: TestUser;
  let bob: TestUser;
  let carol: TestUser;
  let conversationId: string;
  let device: DeviceResponse;
  let agentId: string;
  let gateway: WebSocket;

  beforeAll(async () => {
    const created = await createTestApp();
    app = created.app;
    db = created.db;
    cleanup = created.cleanup;
    await app.listen({ port: 0, host: "127.0.0.1" });
    alice = await registerUser(app, "ext_alice");
    bob = await registerUser(app, "ext_bob");
    carol = await registerUser(app, "ext_carol");
    ({ conversationId } = await createFriendPair(app, alice, bob));
    device = await pairDevice(app, bob, "任务产物测试设备");

    const createdAgent = await app.inject({
      method: "POST",
      url: "/v1/agents",
      headers: authorization(bob),
      payload: { displayName: "Bob Artifact Agent", provider: "local-artifact-agent", deviceId: device.deviceId },
    });
    expect(createdAgent.statusCode).toBe(201);
    agentId = (createdAgent.json() as AgentResponse).id;

    const granted = await app.inject({
      method: "POST",
      url: `/v1/agents/${agentId}/permissions`,
      headers: authorization(bob),
      payload: { userId: alice.id, allowedTypes: ["text", "task_request"] },
    });
    expect(granted.statusCode).toBe(201);

    gateway = await openGateway(app, device.deviceToken);
    await waitForEvent(gateway, "ready");
  });

  afterAll(async () => {
    gateway?.close();
    await cleanup();
  });

  async function createTask(clientMessageId: string, goal = "生成测试报告") {
    return app.inject({
      method: "POST",
      url: "/v1/tasks",
      headers: authorization(alice),
      payload: {
        conversationId,
        targetAgentId: agentId,
        goal,
        clientMessageId,
        scope: { tools: ["read_files"], allowedPaths: ["D:/notes"], timeoutSeconds: 30 },
      },
    });
  }

  async function approveAndDeliver(taskId: string): Promise<void> {
    const deliveredPromise = waitForEvent(gateway, "deliver_task");
    const approved = await app.inject({
      method: "POST",
      url: `/v1/tasks/${taskId}/approval`,
      headers: authorization(bob),
      payload: { decision: "approve" },
    });
    expect(approved.statusCode).toBe(200);
    const delivered = await deliveredPromise;
    expect(delivered.taskId).toBe(taskId);
  }

  async function uploadArtifact(
    token: string,
    taskId: string,
    fileName: string,
    mimeType: string,
    content: Buffer,
  ) {
    return app.inject({
      method: "POST",
      url: `/v1/tasks/${taskId}/artifacts`,
      headers: { authorization: `Bearer ${token}` },
      payload: { fileName, mimeType, dataBase64: content.toString("base64") },
    });
  }

  it("任务重试创建新的 attempt，保留原终态并重新进入审批", async () => {
    const sent = await createTask("ext-retry-1");
    expect(sent.statusCode).toBe(201);
    const task = (sent.json() as { task: TaskDTO }).task;

    // 未结束任务不可重试
    const early = await app.inject({
      method: "POST",
      url: `/v1/tasks/${task.id}/retry`,
      headers: authorization(alice),
      payload: { clientMessageId: "ext-retry-early" },
    });
    expect(early.statusCode).toBe(409);
    expect(early.json()).toMatchObject({ error_code: "TASK_NOT_RETRYABLE" });

    // 非发起人（所有者）不可重试；无关用户返回 404
    const ownerRetry = await app.inject({
      method: "POST",
      url: `/v1/tasks/${task.id}/retry`,
      headers: authorization(bob),
      payload: { clientMessageId: "ext-retry-owner" },
    });
    expect(ownerRetry.statusCode).toBe(403);
    expect(ownerRetry.json()).toMatchObject({ error_code: "PERMISSION_DENIED" });
    const outsiderRetry = await app.inject({
      method: "POST",
      url: `/v1/tasks/${task.id}/retry`,
      headers: authorization(carol),
      payload: { clientMessageId: "ext-retry-outsider" },
    });
    expect(outsiderRetry.statusCode).toBe(404);

    await approveAndDeliver(task.id);
    gateway.send(JSON.stringify({
      kind: "task_update",
      taskId: task.id,
      agentId,
      state: "processing",
    }));
    await vi.waitFor(async () => {
      expect((await db.task.findUniqueOrThrow({ where: { id: task.id } })).status).toBe("processing");
    });
    gateway.send(JSON.stringify({
      kind: "task_update",
      taskId: task.id,
      agentId,
      state: "failed",
      errorCode: "TEST_FAILURE",
    }));
    await vi.waitFor(async () => {
      expect((await db.task.findUniqueOrThrow({ where: { id: task.id } })).status).toBe("failed");
    });

    const retried = await app.inject({
      method: "POST",
      url: `/v1/tasks/${task.id}/retry`,
      headers: authorization(alice),
      payload: { clientMessageId: "ext-retry-2" },
    });
    expect(retried.statusCode).toBe(201);
    const retryBody = retried.json() as { task: TaskDTO; duplicate: boolean };
    expect(retryBody.duplicate).toBe(false);
    const retryTask = retryBody.task;
    expect(retryTask.id).not.toBe(task.id);
    expect(retryTask.messageId).not.toBe(task.messageId);
    expect(retryTask.status).toBe("awaiting_approval");
    expect(retryTask.attemptNumber).toBe(2);
    expect(retryTask.retryOfTaskId).toBe(task.id);
    expect(retryTask.approval?.decision).toBeNull();

    // 原任务保持失败终态
    const original = await db.task.findUniqueOrThrow({ where: { id: task.id } });
    expect(original.status).toBe("failed");
    expect(original.attemptNumber).toBe(1);

    // 重复 clientMessageId 幂等返回同一重试任务
    const duplicate = await app.inject({
      method: "POST",
      url: `/v1/tasks/${task.id}/retry`,
      headers: authorization(alice),
      payload: { clientMessageId: "ext-retry-2" },
    });
    expect(duplicate.statusCode).toBe(200);
    expect((duplicate.json() as { task: TaskDTO; duplicate: boolean }).task.id).toBe(retryTask.id);
    expect((duplicate.json() as { duplicate: boolean }).duplicate).toBe(true);

    // 新 attempt 审批通过后会重新投递 Gateway
    const deliveredPromise = waitForEvent(gateway, "deliver_task");
    const approved = await app.inject({
      method: "POST",
      url: `/v1/tasks/${retryTask.id}/approval`,
      headers: authorization(bob),
      payload: { decision: "approve" },
    });
    expect(approved.statusCode).toBe(200);
    const delivered = await deliveredPromise;
    expect(delivered.taskId).toBe(retryTask.id);
    gateway.send(JSON.stringify({
      kind: "task_update",
      taskId: retryTask.id,
      agentId,
      state: "completed",
      resultBody: "第 2 次尝试完成",
    }));
    await vi.waitFor(async () => {
      expect((await db.task.findUniqueOrThrow({ where: { id: retryTask.id } })).status).toBe("completed");
    });

    const detail = await app.inject({
      method: "GET",
      url: `/v1/tasks/${retryTask.id}`,
      headers: authorization(alice),
    });
    expect(detail.statusCode).toBe(200);
    expect((detail.json() as TaskDetailResponse).events.map((event) => event.type)).toEqual(
      expect.arrayContaining(["requested", "retry", "approved", "completed"]),
    );
  });

  it("任务产物：审批前拒绝上传，执行中由设备凭证上传，任务双方可下载", async () => {
    const sent = await createTask("ext-artifact-1", "生成报告产物");
    expect(sent.statusCode).toBe(201);
    const task = (sent.json() as { task: TaskDTO }).task;
    const content = Buffer.from("report artifact content\n", "utf8");

    // 未审批前 Gateway 不能上传产物
    const beforeApproval = await uploadArtifact(
      device.deviceToken,
      task.id,
      "report.txt",
      "text/plain",
      content,
    );
    expect(beforeApproval.statusCode).toBe(409);
    expect(beforeApproval.json()).toMatchObject({ error_code: "APPROVAL_REQUIRED" });

    await approveAndDeliver(task.id);
    gateway.send(JSON.stringify({
      kind: "task_update",
      taskId: task.id,
      agentId,
      state: "processing",
    }));
    await vi.waitFor(async () => {
      expect((await db.task.findUniqueOrThrow({ where: { id: task.id } })).status).toBe("processing");
    });

    // 会话 token 不能冒充设备凭证
    const sessionTokenAttempt = await uploadArtifact(alice.token, task.id, "report.txt", "text/plain", content);
    expect(sessionTokenAttempt.statusCode).toBe(401);

    // 其他用户的设备凭证不能向该任务上传产物
    const aliceDevice = await pairDevice(app, alice, "Alice 设备");
    const otherDeviceAttempt = await uploadArtifact(
      aliceDevice.deviceToken,
      task.id,
      "report.txt",
      "text/plain",
      content,
    );
    expect(otherDeviceAttempt.statusCode).toBe(404);

    // 非法类型被拒绝
    const badType = await uploadArtifact(device.deviceToken, task.id, "evil.exe", "application/x-msdownload", content);
    expect(badType.statusCode).toBe(400);

    const uploaded = await uploadArtifact(device.deviceToken, task.id, "report.txt", "text/plain", content);
    expect(uploaded.statusCode).toBe(201);
    const artifact = uploaded.json() as TaskDTO["artifacts"][number];
    expect(artifact.fileName).toBe("report.txt");
    expect(artifact.sizeBytes).toBe(content.length);

    gateway.send(JSON.stringify({
      kind: "task_update",
      taskId: task.id,
      agentId,
      state: "completed",
      resultBody: "报告已生成",
    }));
    await vi.waitFor(async () => {
      expect((await db.task.findUniqueOrThrow({ where: { id: task.id } })).status).toBe("completed");
    });

    const detail = await app.inject({
      method: "GET",
      url: `/v1/tasks/${task.id}`,
      headers: authorization(alice),
    });
    expect(detail.statusCode).toBe(200);
    const detailBody = detail.json() as TaskDetailResponse;
    expect(detailBody.task.artifacts.map((item) => item.id)).toEqual([artifact.id]);
    expect(detailBody.events.map((event) => event.type)).toContain("artifact");

    // 发起人与所有者均可下载，内容一致
    for (const user of [alice, bob]) {
      const download = await app.inject({
        method: "GET",
        url: `/v1/tasks/${task.id}/artifacts/${artifact.id}`,
        headers: authorization(user),
      });
      expect(download.statusCode).toBe(200);
      expect(download.headers["x-content-type-options"]).toBe("nosniff");
      expect(download.headers["content-disposition"]).toContain("attachment");
      expect(Buffer.from(download.rawPayload).equals(content)).toBe(true);
    }

    // 无关用户不能下载产物或查看任务
    const outsider = await app.inject({
      method: "GET",
      url: `/v1/tasks/${task.id}/artifacts/${artifact.id}`,
      headers: authorization(carol),
    });
    expect(outsider.statusCode).toBe(404);

    const audit = await db.auditEvent.findFirst({
      where: { action: "task.artifact", resourceId: task.id, decision: "allow" },
    });
    expect(audit).toBeTruthy();

    // 任务结束后不能再上传产物
    const afterComplete = await uploadArtifact(
      device.deviceToken,
      task.id,
      "late.txt",
      "text/plain",
      Buffer.from("late"),
    );
    expect(afterComplete.statusCode).toBe(409);

    // 解除好友关系后任务产物下载被拒绝
    const remove = await app.inject({
      method: "DELETE",
      url: `/v1/friends/${bob.id}`,
      headers: authorization(alice),
    });
    expect(remove.statusCode).toBe(200);
    const denied = await app.inject({
      method: "GET",
      url: `/v1/tasks/${task.id}/artifacts/${artifact.id}`,
      headers: authorization(alice),
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toMatchObject({ error_code: "FRIEND_REQUIRED" });
  });
});
