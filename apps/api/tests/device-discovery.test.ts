import type { PrismaClient } from "@prisma/client";
import { WebSocket } from "ws";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createTestApp, type TestApp } from "./helpers/test-app.js";
import { authorization, registerUser, type TestUser } from "./helpers/users.js";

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
        // 忽略无法解析的帧。
      }
    };
    socket.on("message", listener);
  });
}

async function createDeviceRequest(app: TestApp, name = "自动接入测试设备") {
  const created = await app.inject({
    method: "POST",
    url: "/v1/devices/requests",
    payload: { deviceName: name, platform: "win32-x64", gatewayVersion: "0.1.0" },
  });
  expect(created.statusCode).toBe(201);
  return created.json() as { requestId: string; pollToken: string; expiresAt: string };
}

describe("本地 Agent 自动发现与一键绑定（免配对码接入）", () => {
  let app: TestApp;
  let db: PrismaClient;
  let cleanup: () => Promise<void>;

  beforeAll(async () => {
    const created = await createTestApp();
    app = created.app;
    db = created.db;
    cleanup = created.cleanup;
    await app.listen({ port: 0, host: "127.0.0.1" });
  });

  afterAll(async () => {
    await cleanup();
  });

  it("TC-039：设备请求一键允许、自动发现本机 Agent、一键绑定并上线", async () => {
    const owner = await registerUser(app, "discover_owner");
    const stranger = await registerUser(app, "discover_stranger");
    const request = await createDeviceRequest(app);

    // 未登录不能查看待接入列表或批准。
    const anonymousList = await app.inject({ method: "GET", url: "/v1/devices/requests" });
    expect(anonymousList.statusCode).toBe(401);
    const anonymousApprove = await app.inject({
      method: "POST",
      url: `/v1/devices/requests/${request.requestId}/approve`,
    });
    expect(anonymousApprove.statusCode).toBe(401);

    const pending = await app.inject({
      method: "GET",
      url: "/v1/devices/requests",
      headers: authorization(owner),
    });
    expect(pending.statusCode).toBe(200);
    const pendingList = (pending.json() as { requests: Array<{ id: string; deviceName: string }> }).requests;
    expect(pendingList.some((item) => item.id === request.requestId && item.deviceName === "自动接入测试设备")).toBe(true);

    // 错误的轮询凭证无法查询请求。
    const wrongToken = await app.inject({
      method: "GET",
      url: `/v1/devices/requests/${request.requestId}?token=wrong-token`,
    });
    expect(wrongToken.statusCode).toBe(404);

    const beforeApprove = await app.inject({
      method: "GET",
      url: `/v1/devices/requests/${request.requestId}?token=${encodeURIComponent(request.pollToken)}`,
    });
    expect(beforeApprove.statusCode).toBe(200);
    expect((beforeApprove.json() as { status: string }).status).toBe("pending");

    const approved = await app.inject({
      method: "POST",
      url: `/v1/devices/requests/${request.requestId}/approve`,
      headers: authorization(owner),
    });
    expect(approved.statusCode).toBe(200);
    const approvedBody = approved.json() as { deviceId: string; name: string };
    expect(approvedBody.name).toBe("自动接入测试设备");

    // 重复批准被拒绝。
    const approveAgain = await app.inject({
      method: "POST",
      url: `/v1/devices/requests/${request.requestId}/approve`,
      headers: authorization(owner),
    });
    expect(approveAgain.statusCode).toBe(404);

    // Gateway 轮询取得一次性设备凭证；第二次轮询不再下发凭证。
    const polled = await app.inject({
      method: "GET",
      url: `/v1/devices/requests/${request.requestId}?token=${encodeURIComponent(request.pollToken)}`,
    });
    expect(polled.statusCode).toBe(200);
    const polledBody = polled.json() as { status: string; deviceId: string; deviceToken?: string };
    expect(polledBody.status).toBe("approved");
    expect(polledBody.deviceId).toBe(approvedBody.deviceId);
    expect(polledBody.deviceToken).toBeTruthy();
    const polledAgain = await app.inject({
      method: "GET",
      url: `/v1/devices/requests/${request.requestId}?token=${encodeURIComponent(request.pollToken)}`,
    });
    expect((polledAgain.json() as { deviceToken?: string }).deviceToken).toBeUndefined();

    // Gateway 上线并上报本机发现结果。
    const socket = await openGateway(app, polledBody.deviceToken!, approvedBody.deviceId);
    const ready = await waitForEvent(socket, "ready");
    expect(ready.agents).toEqual([]);
    socket.send(JSON.stringify({
      kind: "device_discovery",
      agents: [
        { key: "claude_code", label: "Claude Code", commandPath: "C:\\Users\\demo\\npm\\claude.cmd", version: "2.1.0" },
        { key: "opencode", label: "OpenCode", commandPath: "C:\\Users\\demo\\npm\\opencode.cmd", version: null },
        { key: "trae", label: "Trae CN", commandPath: "C:\\Users\\demo\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Trae CN\\Trae CN.lnk", version: null },
      ],
    }));

    await vi.waitFor(async () => {
      const response = await app.inject({
        method: "GET",
        url: "/v1/devices/discovered",
        headers: authorization(owner),
      });
      expect(response.statusCode).toBe(200);
      const body = response.json() as {
        devices: Array<{
          id: string;
          connected: boolean;
          agents: Array<{ key: string; label: string; boundAgentId: string | null; version: string | null; commandPath?: string }>;
        }>;
      };
      const device = body.devices.find((item) => item.id === approvedBody.deviceId);
      expect(device?.connected).toBe(true);
      expect(device?.agents.map((agent) => agent.key).sort()).toEqual(["claude_code", "opencode", "trae"]);
      expect(device?.agents.find((agent) => agent.key === "claude_code")?.version).toBe("2.1.0");
      // 仅识别到 IDE/桌面应用的条目（无 CLI 版本）同样上报，并使用统一展示名。
      expect(device?.agents.find((agent) => agent.key === "trae")).toMatchObject({ label: "Trae", version: null });
      // 安装/可执行路径属于内部细节，不下发给前端。
      expect(device?.agents.every((agent) => !("commandPath" in agent))).toBe(true);
      expect(device?.agents.every((agent) => agent.boundAgentId === null)).toBe(true);
    });

    // 他人无法把该设备上的 Agent 绑定到自己的账号。
    const strangerBind = await app.inject({
      method: "POST",
      url: `/v1/devices/${approvedBody.deviceId}/discovered/claude_code/bind`,
      headers: authorization(stranger),
      payload: {},
    });
    expect(strangerBind.statusCode).toBe(404);

    // 所有者一键绑定。
    const assignedPromise = waitForEvent(socket, "agent_assigned");
    const bound = await app.inject({
      method: "POST",
      url: `/v1/devices/${approvedBody.deviceId}/discovered/claude_code/bind`,
      headers: authorization(owner),
      payload: { displayName: "本机 Claude" },
    });
    expect(bound.statusCode).toBe(201);
    const agent = bound.json() as { id: string; displayName: string; provider: string; status: string; deviceId: string };
    expect(agent.displayName).toBe("本机 Claude");
    expect(agent.provider).toBe("claude_code");
    expect(agent.deviceId).toBe(approvedBody.deviceId);
    expect(agent.status).toBe("offline");
    const assigned = await assignedPromise;
    expect(assigned.agentId).toBe(agent.id);
    expect(assigned.provider).toBe("claude_code");

    // 重复绑定返回冲突。
    const duplicate = await app.inject({
      method: "POST",
      url: `/v1/devices/${approvedBody.deviceId}/discovered/claude_code/bind`,
      headers: authorization(owner),
      payload: {},
    });
    expect(duplicate.statusCode).toBe(409);
    expect((duplicate.json() as { error_code: string }).error_code).toBe("AGENT_ALREADY_BOUND");

    // Gateway 收到分配事件后上报在线，列表与发现结果同步显示已绑定在线。
    socket.send(JSON.stringify({ kind: "agent_status", agentId: agent.id, status: "online" }));
    await vi.waitFor(async () => {
      const list = await app.inject({ method: "GET", url: "/v1/agents", headers: authorization(owner) });
      const items = list.json() as Array<{ id: string; status: string }>;
      expect(items.find((item) => item.id === agent.id)?.status).toBe("online");
    });
    const discoveredAfterBind = await app.inject({
      method: "GET",
      url: "/v1/devices/discovered",
      headers: authorization(owner),
    });
    const discoveredDevice = (discoveredAfterBind.json() as {
      devices: Array<{ id: string; agents: Array<{ key: string; boundAgentId: string | null; boundAgentStatus: string | null }> }>;
    }).devices.find((item) => item.id === approvedBody.deviceId);
    expect(
      discoveredDevice?.agents.find((item) => item.key === "claude_code"),
    ).toMatchObject({ boundAgentId: agent.id, boundAgentStatus: "online" });

    // 重新扫描通过 Gateway 连接发送指令。
    const rescan = await app.inject({
      method: "POST",
      url: `/v1/devices/${approvedBody.deviceId}/rescan`,
      headers: authorization(owner),
    });
    expect(rescan.statusCode).toBe(202);
    await waitForEvent(socket, "rescan_agents");

    // 解绑后再次变为未绑定状态，并重新下发发现结果中的空绑定。
    const unassignedPromise = waitForEvent(socket, "agent_unassigned");
    const removed = await app.inject({
      method: "DELETE",
      url: `/v1/agents/${agent.id}`,
      headers: authorization(owner),
    });
    expect(removed.statusCode).toBe(200);
    expect((await unassignedPromise).agentId).toBe(agent.id);
    await vi.waitFor(async () => {
      const response = await app.inject({
        method: "GET",
        url: "/v1/devices/discovered",
        headers: authorization(owner),
      });
      const device = (response.json() as {
        devices: Array<{ id: string; agents: Array<{ key: string; boundAgentId: string | null }> }>;
      }).devices.find((item) => item.id === approvedBody.deviceId);
      expect(device?.agents.find((item) => item.key === "claude_code")?.boundAgentId).toBeNull();
    });

    await socket.close();
  });

  it("TC-040：拒绝、过期请求不生效且设备离线时不能重扫", async () => {
    const owner = await registerUser(app, "discover_owner2");

    const deniedRequest = await createDeviceRequest(app, "被拒绝的设备");
    const denied = await app.inject({
      method: "POST",
      url: `/v1/devices/requests/${deniedRequest.requestId}/deny`,
      headers: authorization(owner),
    });
    expect(denied.statusCode).toBe(200);
    const pollDenied = await app.inject({
      method: "GET",
      url: `/v1/devices/requests/${deniedRequest.requestId}?token=${encodeURIComponent(deniedRequest.pollToken)}`,
    });
    expect((pollDenied.json() as { status: string }).status).toBe("denied");
    const approveDenied = await app.inject({
      method: "POST",
      url: `/v1/devices/requests/${deniedRequest.requestId}/approve`,
      headers: authorization(owner),
    });
    expect(approveDenied.statusCode).toBe(404);

    const expiredRequest = await createDeviceRequest(app, "过期的设备");
    await db.deviceRequest.update({
      where: { id: expiredRequest.requestId },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });
    const pendingList = await app.inject({
      method: "GET",
      url: "/v1/devices/requests",
      headers: authorization(owner),
    });
    const pendingIds = (pendingList.json() as { requests: Array<{ id: string }> }).requests.map((item) => item.id);
    expect(pendingIds).not.toContain(expiredRequest.requestId);
    const pollExpired = await app.inject({
      method: "GET",
      url: `/v1/devices/requests/${expiredRequest.requestId}?token=${encodeURIComponent(expiredRequest.pollToken)}`,
    });
    expect((pollExpired.json() as { status: string }).status).toBe("expired");
    const approveExpired = await app.inject({
      method: "POST",
      url: `/v1/devices/requests/${expiredRequest.requestId}/approve`,
      headers: authorization(owner),
    });
    expect(approveExpired.statusCode).toBe(404);

    // 设备离线时无法重新扫描。
    const offlineDevice = await db.device.create({
      data: {
        userId: owner.id,
        name: "离线设备",
        platform: "test",
        tokenHash: "offline-device-token-hash",
      },
    });
    const rescanOffline = await app.inject({
      method: "POST",
      url: `/v1/devices/${offlineDevice.id}/rescan`,
      headers: authorization(owner),
    });
    expect(rescanOffline.statusCode).toBe(409);
    expect((rescanOffline.json() as { error_code: string }).error_code).toBe("DEVICE_OFFLINE");

    const bindWithoutDiscovery = await app.inject({
      method: "POST",
      url: `/v1/devices/${offlineDevice.id}/discovered/claude_code/bind`,
      headers: authorization(owner),
      payload: {},
    });
    expect(bindWithoutDiscovery.statusCode).toBe(404);
  });
});
