import type { FastifyInstance } from "fastify";
import { ERROR_CODES, isValidAgentProvider, normalizeAgentProvider, type TaskApprovalPolicy } from "@mesh/contracts";
import { db } from "../db.js";
import { AppError } from "../errors.js";
import { requireAuth } from "../auth/session.js";
import { recordAudit } from "../services/audit.js";
import { areFriends, hasBlockBetween, toProfileForViewer } from "./friends.js";
import { toAgentSummary } from "./devices.js";
import { emitToUser, sendToDevice } from "../services/realtime.js";
import { cancelActiveTasksByAgent } from "../services/tasks.js";
import { parseApprovalPolicy } from "../services/approval-policy.js";

const MAX_NAME_LENGTH = 80;

type AgentRow = {
  id: string;
  userId: string;
  displayName: string;
  provider: string;
  approvalPolicy: string;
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
      approvalPolicy?: unknown;
    };
    const displayName = validateAgentName(body.displayName);
    const approvalPolicy: TaskApprovalPolicy =
      body.approvalPolicy === undefined ? { mode: "owner_only", tools: [] } : parseApprovalPolicy(body.approvalPolicy);
    const provider = normalizeAgentProvider(body.provider ?? "echo");
    if (!isValidAgentProvider(provider)) {
      throw new AppError(422, ERROR_CODES.VALIDATION_ERROR, "Provider 标识只能是 1 到 64 位小写字母、数字、下划线或连字符");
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
        approvalPolicy: JSON.stringify(approvalPolicy),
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
    if (agent.deviceId) {
      sendToDevice(agent.deviceId, { kind: "agent_assigned", agentId: agent.id, provider: agent.provider });
    }
    emitToUser(viewer.id, { kind: "device.updated" });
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
      approvalPolicy?: unknown;
    };
    const agent = await getOwnedAgent(params.agentId ?? "", viewer.id);
    if (body.deviceId) {
      await validateOwnedDevice(body.deviceId, viewer.id);
    }
    const approvalPolicy =
      body.approvalPolicy !== undefined ? parseApprovalPolicy(body.approvalPolicy) : undefined;
    const updated = await db.agent.update({
      where: { id: agent.id },
      data: {
        ...(body.displayName !== undefined ? { displayName: validateAgentName(body.displayName) } : {}),
        ...(body.isDefaultReceiver !== undefined ? { isDefaultReceiver: body.isDefaultReceiver } : {}),
        ...(body.deviceId !== undefined ? { deviceId: body.deviceId } : {}),
        ...(approvalPolicy !== undefined ? { approvalPolicy: JSON.stringify(approvalPolicy) } : {}),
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
    if (body.deviceId !== undefined && body.deviceId !== agent.deviceId) {
      if (agent.deviceId) {
        sendToDevice(agent.deviceId, { kind: "agent_unassigned", agentId: updated.id });
      }
      if (updated.deviceId) {
        sendToDevice(updated.deviceId, { kind: "agent_assigned", agentId: updated.id, provider: updated.provider });
      }
      emitToUser(viewer.id, { kind: "device.updated" });
    }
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
    if (agent.deviceId) {
      sendToDevice(agent.deviceId, { kind: "agent_unassigned", agentId: agent.id });
    }
    emitToUser(viewer.id, { kind: "device.updated" });
    await cancelActiveTasksByAgent(agent.id, "agent_deleted", { actorUserId: viewer.id });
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
    return Promise.all(permissions.map(async (permission) => ({
      id: permission.id,
      grantee: await toProfileForViewer(permission.grantee, viewer.id),
      allowedTypes: JSON.parse(permission.allowedTypes) as string[],
      revokedAt: permission.revokedAt?.toISOString() ?? null,
      createdAt: permission.createdAt.toISOString(),
    })));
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
    const allowedTypesRaw = Array.isArray(body.allowedTypes) ? body.allowedTypes : ["text"];
    const allowedTypes = [...new Set(allowedTypesRaw)];
    if (
      allowedTypes.length === 0 ||
      allowedTypes.some((type) => type !== "text" && type !== "task_request")
    ) {
      throw new AppError(400, ERROR_CODES.MESSAGE_TYPE_NOT_ALLOWED, "仅允许分享普通文本（text）与任务请求（task_request）能力");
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
      grantee: await toProfileForViewer(grantee, viewer.id),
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
    await cancelActiveTasksByAgent(agent.id, "permission_revoked", {
      granteeUserId: permission.granteeUserId,
      actorUserId: viewer.id,
    });
    return { ok: true };
  });
}
