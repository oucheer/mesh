import { WebSocket } from "ws";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createTestApp, type TestApp } from "./helpers/test-app.js";
import { authorization, createFriendPair, registerUser, type TestUser } from "./helpers/users.js";

type DeviceResponse = { deviceId: string; deviceToken: string };
type ApprovalDTO = {
  id: string;
  step: number;
  approverUserId: string;
  approverRole: "requester" | "owner";
  decision: "approved" | "denied" | null;
  decisionNote: string | null;
  decidedAt: string | null;
};
type TaskDTO = {
  id: string;
  status: string;
  approval: ApprovalDTO | null;
  approvals: ApprovalDTO[];
  attemptNumber: number;
  retryOfTaskId: string | null;
};
type TaskResponse = { task: TaskDTO; message: { id: string }; duplicate: boolean };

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

describe("多级/条件审批策略", () => {
  let app: TestApp;
  let cleanup: () => Promise<void>;
  let alice: TestUser;
  let bob: TestUser;
  let carol: TestUser;
  let conversationId: string;
  let agentId: string;
  let gateway: WebSocket;
  let gatewayEvents: any[];
  let sequence = 0;

  async function createTask(
    user: TestUser,
    overrides: { goal?: string; scope?: Record<string, unknown> } = {},
  ): Promise<TaskResponse> {
    sequence += 1;
    const response = await app.inject({
      method: "POST",
      url: "/v1/tasks",
      headers: authorization(user),
      payload: {
        conversationId,
        targetAgentId: agentId,
        goal: overrides.goal ?? "执行受控任务",
        scope: overrides.scope ?? { tools: ["shell"], allowedPaths: [], timeoutSeconds: 30 },
        clientMessageId: `approval-${sequence}`,
      },
    });
    expect(response.statusCode).toBe(201);
    return response.json() as TaskResponse;
  }

  async function decide(user: TestUser, taskId: string, decision: "approve" | "deny" | string, note?: string) {
    return app.inject({
      method: "POST",
      url: `/v1/tasks/${taskId}/approval`,
      headers: authorization(user),
      payload: { decision, note },
    });
  }

  beforeAll(async () => {
    const created = await createTestApp();
    app = created.app;
    cleanup = created.cleanup;
    await app.listen({ port: 0, host: "127.0.0.1" });

    alice = await registerUser(app, "approval_alice", "Alice");
    bob = await registerUser(app, "approval_bob", "Bob");
    carol = await registerUser(app, "approval_carol", "Carol");
    ({ conversationId } = await createFriendPair(app, alice, bob));

    const pairing = await app.inject({
      method: "POST",
      url: "/v1/devices/pairings",
      headers: authorization(bob),
      payload: { deviceName: "审批测试设备", platform: "test" },
    });
    const { pairingCode } = pairing.json() as { pairingCode: string };
    const completed = await app.inject({
      method: "POST",
      url: "/v1/devices/pairings/complete",
      payload: { code: pairingCode, deviceName: "审批测试设备", platform: "test" },
    });
    const device = completed.json() as DeviceResponse;

    const agentResponse = await app.inject({
      method: "POST",
      url: "/v1/agents",
      headers: authorization(bob),
      payload: { displayName: "Bob 审批 Agent", provider: "local-approval-agent", deviceId: device.deviceId },
    });
    expect(agentResponse.statusCode).toBe(201);
    agentId = (agentResponse.json() as { id: string }).id;
    expect((agentResponse.json() as { approvalPolicy: { mode: string; tools: string[] } }).approvalPolicy).toEqual({
      mode: "owner_only",
      tools: [],
    });

    const shared = await app.inject({
      method: "POST",
      url: `/v1/agents/${agentId}/permissions`,
      headers: authorization(bob),
      payload: { userId: alice.id, allowedTypes: ["text", "task_request"] },
    });
    expect(shared.statusCode).toBe(201);

    gateway = await openGateway(app, device.deviceToken);
    gatewayEvents = [];
    gateway.on("message", (raw: unknown) => {
      try {
        gatewayEvents.push(JSON.parse(String(raw)));
      } catch {
        // 忽略无法解析的帧。
      }
    });
  });

  afterAll(async () => {
    gateway?.close();
    await cleanup();
  });

  it("审批策略校验：非法 mode / tools / 未知字段被拒绝", async () => {
    const cases = [
      { mode: "all_hands", tools: [] },
      { mode: "two_person", tools: ["rm_rf"] },
      { mode: "owner_only", tools: "shell" },
      { mode: "owner_only", extra: true },
      "two_person",
    ];
    for (const approvalPolicy of cases) {
      const response = await app.inject({
        method: "PATCH",
        url: `/v1/agents/${agentId}`,
        headers: authorization(bob),
        payload: { approvalPolicy },
      });
      expect(response.statusCode).toBe(400);
    }
    // 非所有者不能修改策略（IDOR）
    const idor = await app.inject({
      method: "PATCH",
      url: `/v1/agents/${agentId}`,
      headers: authorization(alice),
      payload: { approvalPolicy: { mode: "owner_only", tools: [] } },
    });
    expect(idor.statusCode).toBe(404);
  });

  it("two_person + 条件工具：命中 shell 时才升级为发起人→所有者两级审批", async () => {
    const patched = await app.inject({
      method: "PATCH",
      url: `/v1/agents/${agentId}`,
      headers: authorization(bob),
      payload: { approvalPolicy: { mode: "two_person", tools: ["shell"] } },
    });
    expect(patched.statusCode).toBe(200);
    expect((patched.json() as { approvalPolicy: { mode: string; tools: string[] } }).approvalPolicy).toEqual({
      mode: "two_person",
      tools: ["shell"],
    });

    // read_files 未命中条件：仅所有者一级审批
    const readTask = (await createTask(alice, {
      goal: "读取笔记目录",
      scope: { tools: ["read_files"], allowedPaths: ["D:/notes"], timeoutSeconds: 30 },
    })).task;
    expect(readTask.approvals).toHaveLength(1);
    expect(readTask.approvals[0]).toMatchObject({ step: 1, approverRole: "owner", approverUserId: bob.id });
    const delivered = waitForEvent(gateway, "deliver_task");
    const approved = await decide(bob, readTask.id, "approve");
    expect(approved.statusCode).toBe(200);
    expect((await delivered).taskId).toBe(readTask.id);
    gateway.send(JSON.stringify({
      kind: "task_update",
      taskId: readTask.id,
      agentId,
      state: "completed",
      resultBody: "读取完成",
    }));
    await vi.waitFor(async () => {
      const detail = await app.inject({ method: "GET", url: `/v1/tasks/${readTask.id}`, headers: authorization(alice) });
      expect((detail.json() as { task: TaskDTO }).task.status).toBe("completed");
    });
  });

  it("命中条件：发起人先确认、所有者后批准，未完成前不投递 Gateway", async () => {
    gatewayEvents.length = 0;
    const task = (await createTask(alice, { goal: "执行高风险命令" })).task;
    expect(task.status).toBe("awaiting_approval");
    expect(task.approvals.map((step) => [step.step, step.approverRole, step.approverUserId])).toEqual([
      [1, "requester", alice.id],
      [2, "owner", bob.id],
    ]);
    expect(task.approval?.approverRole).toBe("owner");
    expect(task.approval?.decision).toBeNull();

    // 发起人收到“确认”通知，而不是所有者先收到审批通知
    const aliceNotices = await app.inject({ method: "GET", url: "/v1/notifications", headers: authorization(alice) });
    expect((aliceNotices.json() as { items: { type: string; resourceId: string }[] }).items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "task_confirmation_requested", resourceId: task.id }),
      ]),
    );
    expect(
      await app.inject({ method: "GET", url: "/v1/notifications", headers: authorization(bob) }).then((res) =>
        (res.json() as { items: { type: string; resourceId: string }[] }).items.some(
          (item) => item.resourceId === task.id && item.type === "task_approval_requested",
        ),
      ),
    ).toBe(false);

    // 所有者不能跳过发起人确认提前批准
    const earlyByOwner = await decide(bob, task.id, "approve");
    expect(earlyByOwner.statusCode).toBe(409);
    expect((earlyByOwner.json() as { error_code: string }).error_code).toBe("APPROVAL_STEP_PENDING");

    // 无关用户不能审批（IDOR）
    const idor = await decide(carol, task.id, "approve");
    expect(idor.statusCode).toBe(404);

    // 发起人确认后任务仍等待所有者批准，未投递 Gateway
    const confirmed = await decide(alice, task.id, "approve", "确认只执行目标目录内命令");
    expect(confirmed.statusCode).toBe(200);
    const afterConfirm = (confirmed.json() as { task: TaskDTO }).task;
    expect(afterConfirm.status).toBe("awaiting_approval");
    expect(afterConfirm.approvals[0]).toMatchObject({ decision: "approved", approverRole: "requester" });
    expect(afterConfirm.approval?.decision).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(gatewayEvents.some((event) => event.kind === "deliver_task" && event.taskId === task.id)).toBe(false);

    // 所有者此时收到审批请求通知
    const bobNotices = await app.inject({ method: "GET", url: "/v1/notifications", headers: authorization(bob) });
    expect((bobNotices.json() as { items: { type: string; resourceId: string }[] }).items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "task_approval_requested", resourceId: task.id }),
      ]),
    );

    // 发起人不能重复确认
    const repeat = await decide(alice, task.id, "approve");
    expect(repeat.statusCode).toBe(409);
    expect((repeat.json() as { error_code: string }).error_code).toBe("TASK_NOT_PENDING");

    // 所有者最终批准后才投递 Gateway
    const delivered = waitForEvent(gateway, "deliver_task");
    const finalApproval = await decide(bob, task.id, "approve", "允许执行");
    expect(finalApproval.statusCode).toBe(200);
    const finished = (finalApproval.json() as { task: TaskDTO }).task;
    expect(["queued", "processing"]).toContain(finished.status);
    expect(finished.approvals.map((step) => step.decision)).toEqual(["approved", "approved"]);
    expect((await delivered).taskId).toBe(task.id);

    const detail = await app.inject({ method: "GET", url: `/v1/tasks/${task.id}`, headers: authorization(alice) });
    const events = (detail.json() as { events: { type: string; detail: string | null }[] }).events;
    expect(events.filter((event) => event.type === "approval_step").map((event) => event.detail)).toEqual([
      "requester:step1:approved",
      "owner:step2:approved",
    ]);
    expect(events.some((event) => event.type === "approved")).toBe(true);

    gateway.send(JSON.stringify({
      kind: "task_update",
      taskId: task.id,
      agentId,
      state: "completed",
      resultBody: "已执行",
    }));
    await vi.waitFor(async () => {
      const current = await app.inject({ method: "GET", url: `/v1/tasks/${task.id}`, headers: authorization(alice) });
      expect((current.json() as { task: TaskDTO }).task.status).toBe("completed");
    });
  });

  it("发起人拒绝即终止：任务为 rejected，不投递 Gateway，并通知所有者", async () => {
    gatewayEvents.length = 0;
    const task = (await createTask(alice, { goal: "发起人取消的任务" })).task;
    const denied = await decide(alice, task.id, "deny", "重新评估后不执行");
    expect(denied.statusCode).toBe(200);
    const rejected = (denied.json() as { task: TaskDTO }).task;
    expect(rejected.status).toBe("rejected");
    expect(rejected.approvals[0]).toMatchObject({ decision: "denied", decisionNote: "重新评估后不执行" });
    expect(rejected.approval?.decision).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(gatewayEvents.some((event) => event.kind === "deliver_task" && event.taskId === task.id)).toBe(false);

    const bobNotices = await app.inject({ method: "GET", url: "/v1/notifications", headers: authorization(bob) });
    expect((bobNotices.json() as { items: { type: string; resourceId: string }[] }).items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "task_rejected", resourceId: task.id }),
      ]),
    );

    // 所有者再审批终态任务 → 409
    expect((await decide(bob, task.id, "approve")).statusCode).toBe(409);

    // 已取消的双人审批任务重试后，仍按当前策略重新生成两级审批步骤
    const cancelSource = (await createTask(alice, { goal: "确认后取消的任务" })).task;
    expect((await decide(alice, cancelSource.id, "approve")).statusCode).toBe(200);
    const cancelled = await app.inject({
      method: "POST",
      url: `/v1/tasks/${cancelSource.id}/cancel`,
      headers: authorization(alice),
    });
    expect(cancelled.statusCode).toBe(200);
    const retry = await app.inject({
      method: "POST",
      url: `/v1/tasks/${cancelSource.id}/retry`,
      headers: authorization(alice),
      payload: { clientMessageId: "approval-retry-1" },
    });
    expect(retry.statusCode).toBe(201);
    const retried = (retry.json() as { task: TaskDTO }).task;
    expect(retried.attemptNumber).toBe(2);
    expect(retried.retryOfTaskId).toBe(cancelSource.id);
    expect(retried.approvals.map((step) => step.approverRole)).toEqual(["requester", "owner"]);
    expect(retried.approvals.every((step) => step.decision === null)).toBe(true);
  });

  it("two_person 未限定工具时，所有工具组合的任务都需要双人确认", async () => {
    const patched = await app.inject({
      method: "PATCH",
      url: `/v1/agents/${agentId}`,
      headers: authorization(bob),
      payload: { approvalPolicy: { mode: "two_person", tools: [] } },
    });
    expect(patched.statusCode).toBe(200);
    const task = (await createTask(alice, {
      goal: "仅读取目录",
      scope: { tools: ["read_files"], allowedPaths: ["D:/notes"], timeoutSeconds: 30 },
    })).task;
    expect(task.approvals.map((step) => step.approverRole)).toEqual(["requester", "owner"]);
    // 恢复默认策略，避免影响其他测试
    await app.inject({
      method: "PATCH",
      url: `/v1/agents/${agentId}`,
      headers: authorization(bob),
      payload: { approvalPolicy: { mode: "owner_only", tools: [] } },
    });
  });
});
