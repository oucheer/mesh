import type { FastifyInstance } from "fastify";
import { ERROR_CODES, PROVIDER_AVAILABILITY } from "@mesh/contracts";
import { db } from "../db.js";
import { AppError } from "../errors.js";
import { requireAuth } from "../auth/session.js";
import { recordAudit } from "../services/audit.js";
import { areFriends, hasBlockBetween, toProfile } from "./friends.js";
import { toAgentSummary } from "./devices.js";
import { emitToUser } from "../services/realtime.js";

const MAX_NAME_LENGTH = 80;

type AgentRow = {
  id: string;
  userId: string;
  displayName: string;
  provider: string;
  status: string;
  isDefaultReceiver: boolean;
  deviceId: string | null;
};

function validateAgentName(name: string | undefined): string {
  const value = name?.trim() ?? "";
  if (!value || value.length > MAX_NAME_LENGTH) {
    throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, `Agent 名称必须在 1 到 ${MAX_NAME_LENGTH} 个字符之间`);
  }
  return value;
}

async function getOwnedAgent(agentId: string, userId: string): Promise<AgentRow> {
  const agent = await db.agent.findUnique({ where: { id: agentId } });
  if (!agent || agent.userId !== userId || agent.status === "deleted") {
    throw new AppError(404, ERROR_CODES.AGENT_NOT_FOUND, "Agent 不存在");
  }
  return agent;
}

async function validateOwnedDevice(deviceId: string, userId: string): Promise<void> {
  const device = await db.device.findUnique({ where: { id: deviceId } });
  if (!device || device.userId !== userId || device.revokedAt) {
    throw new AppError(404, ERROR_CODES.DEVICE_NOT_FOUND, "设备不存在或已撤销");
  }
}

export function registerAgentRoutes(app: FastifyInstance): void {
  app.get("/v1/agents", async (request) => {
    const viewer = requireAuth(request);
    const agents = await db.agent.findMany({
      where: { userId: viewer.id, status: { not: "deleted" } },
      orderBy: { createdAt: "desc" },
    });
    return agents.map((agent) => toAgentSummary(agent, viewer.id));
  });

  app.post("/v1/agents", async (request, reply) => {
    const viewer = requireAuth(request);
    const body = request.body as {
      displayName?: string;
      provider?: string;
      deviceId?: string;
      isDefaultReceiver?: boolean;
    };
    const displayName = validateAgentName(body.displayName);
    const provider = body.provider ?? "echo";
    const availability = PROVIDER_AVAILABILITY[provider as keyof typeof PROVIDER_AVAILABILITY];
    if (!availability?.available) {
      throw new AppError(422, ERROR_CODES.PROVIDER_NOT_AVAILABLE, `${availability?.label ?? "该 Provider"} 当前不可用`);
    }
    if (body.deviceId) {
      await validateOwnedDevice(body.deviceId, viewer.id);
    }
    const agent = await db.agent.create({
      data: {
        userId: viewer.id,
        displayName,
        provider,
        deviceId: body.deviceId ?? null,
        isDefaultReceiver: body.isDefaultReceiver === true,
      },
    });
    if (agent.isDefaultReceiver) {
      await db.agent.updateMany({
        where: { userId: viewer.id, id: { not: agent.id }, isDefaultReceiver: true },
        data: { isDefaultReceiver: false },
      });
    }
    await recordAudit(db, {
      actorUserId: viewer.id,
      action: "agent.create",
      resourceType: "agent",
      resourceId: agent.id,
    });
    reply.code(201);
    return toAgentSummary(agent, viewer.id);
  });

  app.patch("/v1/agents/:agentId", async (request) => {
    const viewer = requireAuth(request);
    const params = request.params as { agentId?: string };
    const body = request.body as {
      displayName?: string;
      isDefaultReceiver?: boolean;
      deviceId?: string | null;
    };
    const agent = await getOwnedAgent(params.agentId ?? "", viewer.id);
    if (body.deviceId) {
      await validateOwnedDevice(body.deviceId, viewer.id);
    }
    const updated = await db.agent.update({
      where: { id: agent.id },
      data: {
        ...(body.displayName !== undefined ? { displayName: validateAgentName(body.displayName) } : {}),
        ...(body.isDefaultReceiver !== undefined ? { isDefaultReceiver: body.isDefaultReceiver } : {}),
        ...(body.deviceId !== undefined ? { deviceId: body.deviceId } : {}),
      },
    });
    if (updated.isDefaultReceiver) {
      await db.agent.updateMany({
        where: { userId: viewer.id, id: { not: updated.id }, isDefaultReceiver: true },
        data: { isDefaultReceiver: false },
      });
    }
    await recordAudit(db, {
      actorUserId: viewer.id,
      action: "agent.update",
      resourceType: "agent",
      resourceId: updated.id,
    });
    return toAgentSummary(updated, viewer.id);
  });

  app.delete("/v1/agents/:agentId", async (request) => {
    const viewer = requireAuth(request);
    const params = request.params as { agentId?: string };
    const agent = await getOwnedAgent(params.agentId ?? "", viewer.id);
    await db.$transaction(async (tx) => {
      await tx.agentPermission.updateMany({
        where: { agentId: agent.id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      await tx.agent.update({
        where: { id: agent.id },
        data: { status: "deleted", isDefaultReceiver: false, deviceId: null },
      });
    });
    await recordAudit(db, {
      actorUserId: viewer.id,
      action: "agent.delete",
      resourceType: "agent",
      resourceId: agent.id,
    });
    return { ok: true };
  });

  app.get("/v1/agents/:agentId/permissions", async (request) => {
    const viewer = requireAuth(request);
    const params = request.params as { agentId?: string };
    const agent = await getOwnedAgent(params.agentId ?? "", viewer.id);
    const permissions = await db.agentPermission.findMany({
      where: { agentId: agent.id },
      include: { grantee: true },
      orderBy: { createdAt: "desc" },
    });
    return permissions.map((permission) => ({
      id: permission.id,
      grantee: toProfile(permission.grantee, viewer.id),
      allowedTypes: JSON.parse(permission.allowedTypes) as string[],
      revokedAt: permission.revokedAt?.toISOString() ?? null,
      createdAt: permission.createdAt.toISOString(),
    }));
  });

  app.post("/v1/agents/:agentId/permissions", async (request, reply) => {
    const viewer = requireAuth(request);
    const params = request.params as { agentId?: string };
    const body = request.body as { userId?: string; allowedTypes?: string[] };
    const agent = await getOwnedAgent(params.agentId ?? "", viewer.id);
    const grantee = await db.user.findUnique({ where: { id: body.userId ?? "" } });
    if (!grantee || grantee.deletedAt || grantee.status !== "active") {
      throw new AppError(404, ERROR_CODES.USER_NOT_FOUND, "用户不存在");
    }
    if (await hasBlockBetween(viewer.id, grantee.id)) {
      throw new AppError(403, ERROR_CODES.USER_BLOCKED, "无法分享给已拉黑用户");
    }
    if (!(await areFriends(viewer.id, grantee.id))) {
      throw new AppError(403, ERROR_CODES.FRIEND_REQUIRED, "仅可分享给好友");
    }
    const allowedTypes = body.allowedTypes ?? ["text"];
    if (allowedTypes.length !== 1 || allowedTypes[0] !== "text") {
      throw new AppError(400, ERROR_CODES.MESSAGE_TYPE_NOT_ALLOWED, "MVP 仅允许分享普通文本消息能力");
    }
    const permission = await db.agentPermission.upsert({
      where: { agentId_granteeUserId: { agentId: agent.id, granteeUserId: grantee.id } },
      create: { agentId: agent.id, granteeUserId: grantee.id, allowedTypes: JSON.stringify(allowedTypes) },
      update: { allowedTypes: JSON.stringify(allowedTypes), revokedAt: null },
    });
    await recordAudit(db, {
      actorUserId: viewer.id,
      subjectUserId: grantee.id,
      action: "agent.permission.grant",
      resourceType: "agent_permission",
      resourceId: permission.id,
    });
    emitToUser(grantee.id, { kind: "agent.updated", agentId: agent.id });
    reply.code(201);
    return {
      id: permission.id,
      grantee: toProfile(grantee, viewer.id),
      allowedTypes,
      revokedAt: null,
      createdAt: permission.createdAt.toISOString(),
    };
  });

  app.delete("/v1/agents/:agentId/permissions/:permissionId", async (request) => {
    const viewer = requireAuth(request);
    const params = request.params as { agentId?: string; permissionId?: string };
    const agent = await getOwnedAgent(params.agentId ?? "", viewer.id);
    const permission = await db.agentPermission.findUnique({
      where: { id: params.permissionId ?? "" },
      include: { agent: true },
    });
    if (!permission || permission.agentId !== agent.id) {
      throw new AppError(404, ERROR_CODES.AGENT_NOT_FOUND, "授权记录不存在");
    }
    await db.agentPermission.update({
      where: { id: permission.id },
      data: { revokedAt: new Date() },
    });
    await recordAudit(db, {
      actorUserId: viewer.id,
      subjectUserId: permission.granteeUserId,
      action: "agent.permission.revoke",
      resourceType: "agent_permission",
      resourceId: permission.id,
    });
    emitToUser(permission.granteeUserId, { kind: "agent.updated", agentId: agent.id });
    return { ok: true };
  });
}
