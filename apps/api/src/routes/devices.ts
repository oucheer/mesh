import type { FastifyInstance } from "fastify";
import {
  ERROR_CODES,
  KNOWN_PROVIDER_METADATA,
  isValidAgentProvider,
  normalizeAgentProvider,
  type AgentSummary,
  type DeviceRequestCreateResponse,
  type DeviceRequestDTO,
  type DeviceRequestPollResponse,
  type DiscoveredAgentsResponse,
} from "@mesh/contracts";
import { db } from "../db.js";
import { AppError } from "../errors.js";
import { requireAuth } from "../auth/session.js";
import { generateDeviceToken, generatePairingCode, hashOpaqueToken } from "../auth/opaque.js";
import { recordAudit } from "../services/audit.js";
import { consume } from "../services/rate-limit.js";
import {
  emitToUser,
  getDeviceSocket,
  isDeviceOnline,
  sendToDevice,
} from "../services/realtime.js";
import { cancelActiveTasksByDevice } from "../services/tasks.js";
import { parseStoredApprovalPolicy } from "../services/approval-policy.js";
import { decryptSecret, encryptSecret } from "../services/secret-box.js";

const MAX_NAME_LENGTH = 80;
const DEVICE_REQUEST_TTL_MS = 10 * 60 * 1000;
const DEVICE_TOKEN_CONTEXT = "mesh-device-request-v1";

type AgentRow = {
  userId: string;
  id: string;
  displayName: string;
  provider: string;
  approvalPolicy: string;
  status: string;
  isDefaultReceiver: boolean;
  deviceId: string | null;
};

function deviceStatus(device: { revokedAt: Date | null }): "active" | "revoked" {
  return device.revokedAt ? "revoked" : "active";
}

function toAgentSummary(agent: AgentRow, viewerId: string, sharedWithViewer = false): AgentSummary {
  return {
    id: agent.id,
    displayName: agent.displayName,
    provider: agent.provider as AgentSummary["provider"],
    status: agent.status === "online" ? "online" : "offline",
    isDefaultReceiver: agent.isDefaultReceiver,
    deviceId: agent.deviceId,
    sharedWithViewer: viewerId !== agent.userId ? sharedWithViewer : false,
    approvalPolicy: parseStoredApprovalPolicy(agent.approvalPolicy),
  };
}

function validateName(name: string | undefined, fallback: string): string {
  const value = (name ?? fallback).trim();
  if (!value || value.length > MAX_NAME_LENGTH) {
    throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, `设备名称必须在 1 到 ${MAX_NAME_LENGTH} 个字符之间`);
  }
  return value;
}

function validateAgentDisplayName(name: string | undefined, fallback: string): string {
  const value = (name ?? fallback).trim();
  if (!value || value.length > MAX_NAME_LENGTH) {
    throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, `Agent 名称必须在 1 到 ${MAX_NAME_LENGTH} 个字符之间`);
  }
  return value;
}

function toDeviceRequestDTO(request: {
  id: string;
  deviceName: string;
  platform: string;
  createdAt: Date;
  expiresAt: Date;
}): DeviceRequestDTO {
  return {
    id: request.id,
    deviceName: request.deviceName,
    platform: request.platform,
    requestedAt: request.createdAt.toISOString(),
    expiresAt: request.expiresAt.toISOString(),
  };
}

async function getOwnedActiveDevice(deviceId: string, userId: string) {
  const device = await db.device.findUnique({ where: { id: deviceId } });
  if (!device || device.userId !== userId || device.revokedAt || device.status !== "active") {
    throw new AppError(404, ERROR_CODES.DEVICE_NOT_FOUND, "设备不存在或已撤销");
  }
  return device;
}

export function registerDeviceRoutes(app: FastifyInstance): void {
  // ---------------------------------------------------------------------------
  // 旧版配对码流程（保留兼容，网页端已改为“一键允许”设备请求流程）
  // ---------------------------------------------------------------------------

  app.post("/v1/devices/pairings", async (request, reply) => {
    const viewer = requireAuth(request);
    const body = request.body as { deviceName?: string; platform?: string };
    const deviceName = validateName(body.deviceName, "未命名设备");
    if (!consume(`device-pairing:${viewer.id}`, 10, 60 * 60 * 1000)) {
      throw new AppError(429, ERROR_CODES.RATE_LIMITED, "配对请求过于频繁，请稍后再试");
    }
    const expiresAt = new Date(Date.now() + DEVICE_REQUEST_TTL_MS);
    const { code, codeHash } = generatePairingCode();
    const pairing = await db.pairingCode.create({
      data: {
        userId: viewer.id,
        codeHash,
        deviceName,
        platform: body.platform?.trim() || "unknown",
        expiresAt,
      },
    });
    await recordAudit(db, {
      actorUserId: viewer.id,
      action: "device.pairing.create",
      resourceType: "pairing_code",
      resourceId: pairing.id,
    });
    reply.code(201);
    return { pairingCode: code, expiresAt: expiresAt.toISOString(), deviceName };
  });

  app.post("/v1/devices/pairings/complete", async (request, reply) => {
    const body = request.body as { code?: string; deviceName?: string; platform?: string };
    const code = body.code?.trim().toLowerCase();
    if (!code || code.length > 64) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "配对码无效");
    }
    if (!consume(`device-pairing-complete:${request.ip}`, 30, 60 * 60 * 1000)) {
      throw new AppError(429, ERROR_CODES.RATE_LIMITED, "配对尝试过于频繁，请稍后再试");
    }
    const codeHash = hashOpaqueToken(code);
    const pairing = await db.pairingCode.findUnique({ where: { codeHash } });
    if (!pairing || pairing.usedAt || pairing.expiresAt < new Date()) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "配对码无效或已过期");
    }
    const { token, tokenHash } = generateDeviceToken();
    const device = await db.$transaction(async (tx) => {
      await tx.pairingCode.update({
        where: { id: pairing.id },
        data: { usedAt: new Date() },
      });
      return tx.device.create({
        data: {
          userId: pairing.userId,
          name: validateName(body.deviceName, pairing.deviceName),
          platform: body.platform?.trim() || pairing.platform,
          tokenHash,
          lastSeenAt: new Date(),
        },
      });
    });
    await recordAudit(db, {
      actorUserId: pairing.userId,
      action: "device.pairing.complete",
      resourceType: "device",
      resourceId: device.id,
    });
    reply.code(201);
    return { deviceId: device.id, deviceToken: token, name: device.name };
  });

  // ---------------------------------------------------------------------------
  // 免配对码设备接入：Gateway 发起请求 -> 用户在网页点击“允许绑定” -> Gateway 轮询取得设备凭证
  // ---------------------------------------------------------------------------

  app.post("/v1/devices/requests", async (request, reply) => {
    const body = (request.body ?? {}) as {
      deviceName?: string;
      platform?: string;
      gatewayVersion?: string;
    };
    if (!consume(`device-request-create:${request.ip}`, 30, 60 * 60 * 1000)) {
      throw new AppError(429, ERROR_CODES.RATE_LIMITED, "设备接入请求过于频繁，请稍后再试");
    }
    const deviceName = validateName(body.deviceName, "本地 Gateway");
    const platform = typeof body.platform === "string" && body.platform.trim()
      ? body.platform.trim().slice(0, 60)
      : "unknown";
    const gatewayVersion = typeof body.gatewayVersion === "string" && body.gatewayVersion.trim()
      ? body.gatewayVersion.trim().slice(0, 40)
      : null;
    const { token: pollToken, tokenHash: pollTokenHash } = generateDeviceToken();
    const expiresAt = new Date(Date.now() + DEVICE_REQUEST_TTL_MS);
    const created = await db.deviceRequest.create({
      data: { pollTokenHash, deviceName, platform, gatewayVersion, expiresAt },
    });
    reply.code(201).header("cache-control", "no-store");
    const response: DeviceRequestCreateResponse = {
      requestId: created.id,
      pollToken,
      expiresAt: expiresAt.toISOString(),
    };
    return response;
  });

  app.get("/v1/devices/requests", async (request) => {
    requireAuth(request);
    const now = new Date();
    const requests = await db.deviceRequest.findMany({
      where: { status: "pending", expiresAt: { gt: now } },
      orderBy: { createdAt: "asc" },
      take: 20,
    });
    return { requests: requests.map(toDeviceRequestDTO) };
  });

  app.get("/v1/devices/requests/:requestId", async (request, reply) => {
    const params = request.params as { requestId?: string };
    const query = request.query as { token?: string };
    const token = query.token?.trim();
    if (!token) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "缺少轮询凭证");
    }
    const record = await db.deviceRequest.findUnique({ where: { id: params.requestId ?? "" } });
    if (!record || record.pollTokenHash !== hashOpaqueToken(token)) {
      throw new AppError(404, ERROR_CODES.DEVICE_REQUEST_INVALID, "设备接入请求不存在");
    }
    reply.header("cache-control", "no-store");

    let status = record.status;
    if (status === "pending" && record.expiresAt <= new Date()) {
      await db.deviceRequest.updateMany({
        where: { id: record.id, status: "pending" },
        data: { status: "expired" },
      });
      status = "expired";
    }

    if (status === "approved") {
      let deviceToken: string | undefined;
      if (record.deviceTokenEncrypted) {
        // 设备凭证只允许 Gateway 取走一次：通过条件更新确保并发轮询下只有一个请求拿到。
        const cleared = await db.deviceRequest.updateMany({
          where: { id: record.id, deviceTokenEncrypted: record.deviceTokenEncrypted },
          data: { deviceTokenEncrypted: null },
        });
        if (cleared.count === 1) {
          try {
            deviceToken = decryptSecret(record.deviceTokenEncrypted, DEVICE_TOKEN_CONTEXT);
          } catch {
            deviceToken = undefined;
          }
        }
      }
      const approved: DeviceRequestPollResponse = {
        status: "approved",
        ...(record.deviceId ? { deviceId: record.deviceId } : {}),
        name: record.deviceName,
        ...(deviceToken ? { deviceToken } : {}),
      };
      return approved;
    }

    const pendingOrFinal: DeviceRequestPollResponse = { status: status as DeviceRequestPollResponse["status"] };
    return pendingOrFinal;
  });

  app.post("/v1/devices/requests/:requestId/approve", async (request, reply) => {
    const viewer = requireAuth(request);
    const params = request.params as { requestId?: string };
    const record = await db.deviceRequest.findUnique({ where: { id: params.requestId ?? "" } });
    const now = new Date();
    if (!record || record.status !== "pending" || record.expiresAt <= now) {
      throw new AppError(404, ERROR_CODES.DEVICE_REQUEST_INVALID, "设备接入请求不存在或已失效");
    }
    const { token, tokenHash } = generateDeviceToken();
    const encryptedToken = encryptSecret(token, DEVICE_TOKEN_CONTEXT);
    const deviceName = validateName(record.deviceName, "本地 Gateway");
    const device = await db.$transaction(async (tx) => {
      const claimed = await tx.deviceRequest.updateMany({
        where: { id: record.id, status: "pending", expiresAt: { gt: now } },
        data: {
          status: "approved",
          userId: viewer.id,
          deviceTokenEncrypted: encryptedToken,
          approvedAt: now,
        },
      });
      if (claimed.count === 0) {
        throw new AppError(404, ERROR_CODES.DEVICE_REQUEST_INVALID, "设备接入请求已被处理或已过期");
      }
      const created = await tx.device.create({
        data: {
          userId: viewer.id,
          name: deviceName,
          platform: record.platform,
          tokenHash,
          lastSeenAt: null,
        },
      });
      await tx.deviceRequest.update({
        where: { id: record.id },
        data: { deviceId: created.id },
      });
      return created;
    });
    await recordAudit(db, {
      actorUserId: viewer.id,
      action: "device.request.approve",
      resourceType: "device",
      resourceId: device.id,
    });
    emitToUser(viewer.id, { kind: "device.updated" });
    reply.code(200);
    return { deviceId: device.id, name: device.name };
  });

  app.post("/v1/devices/requests/:requestId/deny", async (request, reply) => {
    const viewer = requireAuth(request);
    const params = request.params as { requestId?: string };
    const record = await db.deviceRequest.findUnique({ where: { id: params.requestId ?? "" } });
    const now = new Date();
    if (!record || record.status !== "pending" || record.expiresAt <= now) {
      throw new AppError(404, ERROR_CODES.DEVICE_REQUEST_INVALID, "设备接入请求不存在或已失效");
    }
    const denied = await db.deviceRequest.updateMany({
      where: { id: record.id, status: "pending" },
      data: { status: "denied", deniedAt: now },
    });
    if (denied.count === 0) {
      throw new AppError(404, ERROR_CODES.DEVICE_REQUEST_INVALID, "设备接入请求已被处理或已过期");
    }
    await recordAudit(db, {
      actorUserId: viewer.id,
      action: "device.request.deny",
      resourceType: "device_request",
      resourceId: record.id,
    });
    reply.code(200);
    return { ok: true };
  });

  // ---------------------------------------------------------------------------
  // 设备列表 / 本地 Agent 自动发现与一键绑定
  // ---------------------------------------------------------------------------

  app.get("/v1/devices", async (request) => {
    const viewer = requireAuth(request);
    const devices = await db.device.findMany({
      where: { userId: viewer.id },
      include: { agents: { select: { id: true, status: true } } },
      orderBy: { pairedAt: "desc" },
    });
    return devices.map((device) => ({
      id: device.id,
      name: device.name,
      platform: device.platform,
      status: deviceStatus(device),
      lastSeenAt: device.lastSeenAt?.toISOString() ?? null,
      agentCount: device.agents.filter((agent) => agent.status !== "deleted").length,
      connected: deviceStatus(device) === "active" && isDeviceOnline(device.id),
    }));
  });

  app.get("/v1/devices/discovered", async (request) => {
    const viewer = requireAuth(request);
    const [devices, boundAgents] = await Promise.all([
      db.device.findMany({
        where: { userId: viewer.id, revokedAt: null, status: "active" },
        include: { discoveredAgents: { orderBy: [{ detectedAt: "desc" }, { key: "asc" }] } },
        orderBy: { pairedAt: "desc" },
      }),
      db.agent.findMany({
        where: { userId: viewer.id, status: { not: "deleted" }, deviceId: { not: null } },
        select: { id: true, deviceId: true, provider: true, status: true },
      }),
    ]);
    const boundByKey = new Map(
      boundAgents.map((agent) => [`${agent.deviceId}:${normalizeAgentProvider(agent.provider)}`, agent]),
    );
    const response: DiscoveredAgentsResponse = {
      devices: devices.map((device) => ({
        id: device.id,
        name: device.name,
        platform: device.platform,
        connected: isDeviceOnline(device.id),
        agents: device.discoveredAgents.map((agent) => {
          const bound = boundByKey.get(`${device.id}:${normalizeAgentProvider(agent.key)}`);
          return {
            id: agent.id,
            key: agent.key,
            label: KNOWN_PROVIDER_METADATA[agent.key]?.label ?? agent.label,
            version: agent.version,
            detectedAt: agent.detectedAt.toISOString(),
            boundAgentId: bound?.id ?? null,
            boundAgentStatus: bound ? (bound.status === "online" ? "online" : "offline") : null,
          };
        }),
      })),
    };
    return response;
  });

  app.post("/v1/devices/:deviceId/rescan", async (request, reply) => {
    const viewer = requireAuth(request);
    const params = request.params as { deviceId?: string };
    const device = await getOwnedActiveDevice(params.deviceId ?? "", viewer.id);
    if (!sendToDevice(device.id, { kind: "rescan_agents" })) {
      throw new AppError(409, ERROR_CODES.DEVICE_OFFLINE, "设备当前离线，无法重新扫描本机 Agent");
    }
    reply.code(202);
    return { ok: true };
  });

  app.post("/v1/devices/:deviceId/discovered/:key/bind", async (request, reply) => {
    const viewer = requireAuth(request);
    const params = request.params as { deviceId?: string; key?: string };
    const body = (request.body ?? {}) as { displayName?: string };
    const device = await getOwnedActiveDevice(params.deviceId ?? "", viewer.id);
    const key = normalizeAgentProvider(params.key ?? "");
    if (!isValidAgentProvider(key)) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "Agent 标识无效");
    }
    const discovered = await db.discoveredAgent.findUnique({
      where: { deviceId_key: { deviceId: device.id, key } },
    });
    if (!discovered) {
      throw new AppError(404, ERROR_CODES.AGENT_NOT_FOUND, "本机未检测到该 Agent，请先重新扫描");
    }
    const existing = await db.agent.findFirst({
      where: { userId: viewer.id, deviceId: device.id, provider: key, status: { not: "deleted" } },
    });
    if (existing) {
      throw new AppError(409, ERROR_CODES.AGENT_ALREADY_BOUND, "该本地 Agent 已绑定");
    }
    const displayName = validateAgentDisplayName(body.displayName, discovered.label);
    const agent = await db.agent.create({
      data: {
        userId: viewer.id,
        deviceId: device.id,
        provider: key,
        displayName,
        approvalPolicy: JSON.stringify({ mode: "owner_only", tools: [] }),
        isDefaultReceiver: false,
        status: "offline",
      },
    });
    await recordAudit(db, {
      actorUserId: viewer.id,
      action: "agent.bind",
      resourceType: "agent",
      resourceId: agent.id,
    });
    sendToDevice(device.id, { kind: "agent_assigned", agentId: agent.id, provider: key });
    emitToUser(viewer.id, { kind: "agent.updated", agentId: agent.id });
    emitToUser(viewer.id, { kind: "device.updated" });
    reply.code(201);
    return toAgentSummary(agent as AgentRow, viewer.id);
  });

  app.delete("/v1/devices/:deviceId", async (request) => {
    const viewer = requireAuth(request);
    const params = request.params as { deviceId?: string };
    const device = await db.device.findUnique({
      where: { id: params.deviceId ?? "" },
    });
    if (!device || device.userId !== viewer.id) {
      throw new AppError(404, ERROR_CODES.DEVICE_NOT_FOUND, "设备不存在");
    }
    const boundAgents = await db.agent.findMany({
      where: { deviceId: device.id, status: { not: "deleted" } },
      select: { id: true },
    });
    await db.$transaction(async (tx) => {
      await tx.device.update({
        where: { id: device.id },
        data: { status: "revoked", revokedAt: new Date() },
      });
      await tx.agent.updateMany({
        where: { deviceId: device.id, status: { not: "deleted" } },
        data: { status: "offline" },
      });
    });
    await cancelActiveTasksByDevice(device.id, "device_revoked", viewer.id);
    const socket = getDeviceSocket(device.id);
    socket?.close(1008, "device revoked");
    await recordAudit(db, {
      actorUserId: viewer.id,
      action: "device.revoke",
      resourceType: "device",
      resourceId: device.id,
    });
    emitToUser(viewer.id, { kind: "device.updated" });
    for (const agent of boundAgents) {
      emitToUser(viewer.id, { kind: "agent.updated", agentId: agent.id });
    }
    return { ok: true };
  });
}

export { toAgentSummary, deviceStatus };
