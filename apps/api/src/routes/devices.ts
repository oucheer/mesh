import type { FastifyInstance } from "fastify";
import { ERROR_CODES, PROVIDER_AVAILABILITY, type AgentSummary } from "@mesh/contracts";
import { db } from "../db.js";
import { AppError } from "../errors.js";
import { requireAuth } from "../auth/session.js";
import { generateDeviceToken, generatePairingCode, hashOpaqueToken } from "../auth/opaque.js";
import { recordAudit } from "../services/audit.js";
import { consume } from "../services/rate-limit.js";
import { getDeviceSocket } from "../services/realtime.js";

const MAX_NAME_LENGTH = 80;

type AgentRow = {
  userId: string;
  id: string;
  displayName: string;
  provider: string;
  status: string;
  isDefaultReceiver: boolean;
  deviceId: string | null;
};

function deviceStatus(device: { revokedAt: Date | null }): "active" | "revoked" {
  return device.revokedAt ? "revoked" : "active";
}

function toAgentSummary(agent: AgentRow, viewerId: string, sharedWithViewer = false): AgentSummary {
  const providerAvailable = PROVIDER_AVAILABILITY[agent.provider as keyof typeof PROVIDER_AVAILABILITY]?.available;
  return {
    id: agent.id,
    displayName: agent.displayName,
    provider: agent.provider as AgentSummary["provider"],
    status: agent.status === "online" && providerAvailable ? "online" : "offline",
    isDefaultReceiver: agent.isDefaultReceiver,
    deviceId: agent.deviceId,
    sharedWithViewer: viewerId !== agent.userId ? sharedWithViewer : false,
  };
}

function validateName(name: string | undefined, fallback: string): string {
  const value = (name ?? fallback).trim();
  if (!value || value.length > MAX_NAME_LENGTH) {
    throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, `设备名称必须在 1 到 ${MAX_NAME_LENGTH} 个字符之间`);
  }
  return value;
}

export function registerDeviceRoutes(app: FastifyInstance): void {
  app.post("/v1/devices/pairings", async (request, reply) => {
    const viewer = requireAuth(request);
    const body = request.body as { deviceName?: string; platform?: string };
    const deviceName = validateName(body.deviceName, "未命名设备");
    if (!consume(`device-pairing:${viewer.id}`, 10, 60 * 60 * 1000)) {
      throw new AppError(429, ERROR_CODES.RATE_LIMITED, "配对请求过于频繁，请稍后再试");
    }
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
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

  app.get("/v1/devices", async (request) => {
    const viewer = requireAuth(request);
    const devices = await db.device.findMany({
      where: { userId: viewer.id },
      include: { agents: { select: { id: true } } },
      orderBy: { pairedAt: "desc" },
    });
    return devices.map((device) => ({
      id: device.id,
      name: device.name,
      platform: device.platform,
      status: deviceStatus(device),
      lastSeenAt: device.lastSeenAt?.toISOString() ?? null,
      agentCount: device.agents.length,
    }));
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
    await db.$transaction(async (tx) => {
      await tx.device.update({
        where: { id: device.id },
        data: { status: "revoked", revokedAt: new Date() },
      });
      await tx.agent.updateMany({
        where: { deviceId: device.id },
        data: { status: "offline" },
      });
    });
    const socket = getDeviceSocket(device.id);
    socket?.close(1008, "device revoked");
    await recordAudit(db, {
      actorUserId: viewer.id,
      action: "device.revoke",
      resourceType: "device",
      resourceId: device.id,
    });
    return { ok: true };
  });
}

export { toAgentSummary, deviceStatus };
