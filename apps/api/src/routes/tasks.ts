import { Prisma } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import {
  ERROR_CODES,
  type TaskScope,
  type TaskStatus,
  type TaskTool,
  type UserProfile,
} from "@mesh/contracts";
import { db } from "../db.js";
import { AppError } from "../errors.js";
import { requireAuth } from "../auth/session.js";
import { authenticateDeviceToken, bearerToken } from "../auth/device.js";
import { recordAudit } from "../services/audit.js";
import { consume } from "../services/rate-limit.js";
import { emitToUser } from "../services/realtime.js";
import {
  MAX_ATTACHMENT_BYTES,
  assertAllowedMimeType,
  decodeBase64Strict,
  sanitizeFileName,
} from "../services/attachments.js";
import { readObject } from "../services/storage.js";
import { addTaskArtifact } from "../services/task-artifacts.js";
import {
  approveTask,
  buildApprovalSteps,
  cancelTask,
  expireStaleTasks,
  expireTaskIfNeeded,
  loadTask,
  notifyPendingApprover,
  serializeTask,
  taskInclude,
  toMessageDTO,
  type TaskWithRelations,
} from "../services/tasks.js";
import { areFriends, hasBlockBetween, toProfileForViewer } from "./friends.js";

const MAX_GOAL_LENGTH = 4000;
const TASK_TTL_MS = 24 * 60 * 60 * 1000;
const ALLOWED_TOOLS: TaskTool[] = ["read_files", "shell"];
const TASK_STATUSES: TaskStatus[] = [
  "awaiting_approval",
  "queued",
  "processing",
  "completed",
  "failed",
  "rejected",
  "cancelled",
  "expired",
];

function parseScope(input: unknown): TaskScope {
  const raw = (input ?? {}) as { tools?: unknown; allowedPaths?: unknown; timeoutSeconds?: unknown };
  const toolsRaw = Array.isArray(raw.tools) ? raw.tools : [];
  const tools: TaskTool[] = [];
  for (const item of toolsRaw) {
    if (typeof item !== "string" || !ALLOWED_TOOLS.includes(item as TaskTool)) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "任务工具仅支持 read_files 或 shell");
    }
    if (!tools.includes(item as TaskTool)) tools.push(item as TaskTool);
  }
  const pathsRaw = Array.isArray(raw.allowedPaths) ? raw.allowedPaths : [];
  if (pathsRaw.length > 20) {
    throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "allowedPaths 最多 20 项");
  }
  const allowedPaths: string[] = [];
  for (const item of pathsRaw) {
    if (typeof item !== "string") {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "allowedPaths 必须是字符串数组");
    }
    const value = item.trim();
    if (!value || value.length > 260) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "allowedPaths 每项需为 1 到 260 个字符");
    }
    if (value.split(/[\\/]+/).includes("..")) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "allowedPaths 不能包含上级目录引用 ..");
    }
    if (!allowedPaths.includes(value)) allowedPaths.push(value);
  }
  const timeoutRaw = raw.timeoutSeconds === undefined ? 120 : Number(raw.timeoutSeconds);
  if (!Number.isInteger(timeoutRaw) || timeoutRaw < 5 || timeoutRaw > 600) {
    throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "timeoutSeconds 必须为 5 到 600 的整数");
  }
  if (tools.includes("read_files") && allowedPaths.length === 0) {
    throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "选择 read_files 时必须提供至少一个 allowedPaths");
  }
  return { tools, allowedPaths, timeoutSeconds: timeoutRaw };
}

async function peerProfileFor(conversationId: string, viewerId: string): Promise<UserProfile | null> {
  const member = await db.conversationMember.findFirst({
    where: { conversationId, userId: { not: viewerId } },
    include: { user: true },
  });
  return member ? await toProfileForViewer(member.user, viewerId) : null;
}

async function serializeFor(task: TaskWithRelations, viewerId: string) {
  const peer = await peerProfileFor(task.conversationId, viewerId);
  return serializeTask(task, peer);
}

async function getParticipantTask(taskId: string, userId: string): Promise<TaskWithRelations> {
  const task = await loadTask(taskId);
  if (!task || (task.requesterUserId !== userId && task.ownerUserId !== userId)) {
    throw new AppError(404, ERROR_CODES.TASK_NOT_FOUND, "任务不存在");
  }
  return expireTaskIfNeeded(task);
}

export function registerTaskRoutes(app: FastifyInstance): void {
  app.post("/v1/tasks", async (request, reply) => {
    const requester = requireAuth(request);
    const body = request.body as {
      conversationId?: string;
      targetAgentId?: string;
      goal?: string;
      scope?: unknown;
      clientMessageId?: string;
    };
    const conversationId = body.conversationId?.trim() ?? "";
    const targetAgentId = body.targetAgentId?.trim() ?? "";
    const goal = body.goal?.trim() ?? "";
    const clientMessageId = body.clientMessageId?.trim() ?? "";
    if (!conversationId || !targetAgentId) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "conversationId 和 targetAgentId 必填");
    }
    if (!goal || goal.length > MAX_GOAL_LENGTH) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, `任务目标必须在 1 到 ${MAX_GOAL_LENGTH} 个字符之间`);
    }
    if (!clientMessageId || clientMessageId.length > 128) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "clientMessageId 必填且不超过 128 字符");
    }
    const scope = parseScope(body.scope);
    const membership = await db.conversationMember.findUnique({
      where: { conversationId_userId: { conversationId, userId: requester.id } },
      include: { conversation: true },
    });
    if (!membership || membership.conversation.dissolvedAt) {
      throw new AppError(404, ERROR_CODES.CONVERSATION_NOT_FOUND, "会话不存在");
    }
    if (membership.conversation.type !== "direct") {
      throw new AppError(400, ERROR_CODES.MESSAGE_TYPE_NOT_ALLOWED, "群聊暂不支持发起任务请求，请在一对一会话中使用");
    }
    const peerMember = await db.conversationMember.findFirst({
      where: { conversationId, userId: { not: requester.id } },
      include: { user: true },
    });
    if (!peerMember) {
      throw new AppError(404, ERROR_CODES.CONVERSATION_NOT_FOUND, "会话不存在");
    }
    const peer = peerMember.user;
    if (await hasBlockBetween(requester.id, peer.id)) {
      throw new AppError(403, ERROR_CODES.USER_BLOCKED, "无法向该用户发送任务请求");
    }
    if (!(await areFriends(requester.id, peer.id))) {
      throw new AppError(403, ERROR_CODES.FRIEND_REQUIRED, "好友关系已不存在");
    }
    const agent = await db.agent.findUnique({ where: { id: targetAgentId } });
    if (!agent || agent.userId !== peer.id || agent.status === "deleted") {
      throw new AppError(404, ERROR_CODES.AGENT_NOT_FOUND, "目标 Agent 不存在");
    }
    const permission = await db.agentPermission.findFirst({
      where: { agentId: agent.id, granteeUserId: requester.id, revokedAt: null },
    });
    if (!permission) {
      throw new AppError(403, ERROR_CODES.AGENT_NOT_SHARED, "该 Agent 未分享给你");
    }
    const allowedTypes = JSON.parse(permission.allowedTypes) as string[];
    if (!allowedTypes.includes("task_request")) {
      await recordAudit(db, {
        actorUserId: requester.id,
        subjectUserId: peer.id,
        action: "task.request",
        resourceType: "agent",
        resourceId: agent.id,
        decision: "deny",
        detail: "task capability not granted",
      });
      throw new AppError(403, ERROR_CODES.MESSAGE_TYPE_NOT_ALLOWED, "该 Agent 未被授权接收任务请求");
    }
    if (!consume(`task-create:${requester.id}`, 30, 60 * 1000)) {
      throw new AppError(429, ERROR_CODES.RATE_LIMITED, "任务请求过于频繁，请稍后再试");
    }

    const existingMessage = await db.message.findUnique({
      where: {
        conversationId_senderUserId_clientMessageId: {
          conversationId,
          senderUserId: requester.id,
          clientMessageId,
        },
      },
      include: {
        targetAgent: { select: { displayName: true } },
        task: { include: taskInclude },
      },
    });
    if (existingMessage) {
      if (!existingMessage.task) {
        throw new AppError(409, ERROR_CODES.MESSAGE_DUPLICATE, "clientMessageId 已被其他消息占用");
      }
      const seen = await expireTaskIfNeeded(existingMessage.task);
      return {
        task: await serializeFor(seen, requester.id),
        message: toMessageDTO(existingMessage),
        duplicate: true,
      };
    }

    let taskId: string;
    try {
      taskId = await db.$transaction(async (tx) => {
        const lastMessage = await tx.message.findFirst({
          where: { conversationId },
          orderBy: { sequence: "desc" },
          select: { sequence: true },
        });
        const message = await tx.message.create({
          data: {
            conversationId,
            sequence: (lastMessage?.sequence ?? 0) + 1,
            senderUserId: requester.id,
            recipientUserId: peer.id,
            targetAgentId: agent.id,
            type: "task_request",
            body: goal,
            clientMessageId,
            deliveryState: "awaiting_approval",
          },
        });
        await tx.conversation.update({
          where: { id: conversationId },
          data: { lastMessageAt: message.createdAt },
        });
        const expiresAt = new Date(Date.now() + TASK_TTL_MS);
        const task = await tx.task.create({
          data: {
            messageId: message.id,
            conversationId,
            requesterUserId: requester.id,
            ownerUserId: peer.id,
            agentId: agent.id,
            status: "awaiting_approval",
            goal,
            scopeJson: JSON.stringify(scope),
            expiresAt,
          },
        });
        const approvalSteps = buildApprovalSteps(agent.approvalPolicy, scope, requester.id, peer.id, expiresAt);
        await tx.taskApprovalStep.createMany({
          data: approvalSteps.map((step) => ({ ...step, taskId: task.id })),
        });
        // 兼容旧字段：task_approvals 保存所有者审批记录。
        await tx.taskApproval.create({
          data: {
            taskId: task.id,
            approverUserId: peer.id,
            requestedScope: JSON.stringify(scope),
            expiresAt,
          },
        });
        await tx.taskEvent.create({
          data: { taskId: task.id, type: "requested", actorUserId: requester.id },
        });
        return task.id;
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        const duplicate = await db.message.findUnique({
          where: {
            conversationId_senderUserId_clientMessageId: {
              conversationId,
              senderUserId: requester.id,
              clientMessageId,
            },
          },
          include: {
            targetAgent: { select: { displayName: true } },
            task: { include: taskInclude },
          },
        });
        if (duplicate?.task) {
          return {
            task: await serializeFor(duplicate.task, requester.id),
            message: toMessageDTO(duplicate),
            duplicate: true,
          };
        }
      }
      throw error;
    }

    const createdTask = await db.task.findUniqueOrThrow({ where: { id: taskId } });
    const fullMessage = await db.message.findUniqueOrThrow({
      where: { id: createdTask.messageId },
      include: { targetAgent: { select: { displayName: true } } },
    });
    const dto = toMessageDTO(fullMessage);
    emitToUser(requester.id, { kind: "conversation.message", conversationId, message: dto });
    emitToUser(peer.id, { kind: "conversation.message", conversationId, message: dto });

    const task = (await loadTask(taskId))!;
    const requesterProfile = await toProfileForViewer(
      await db.user.findUniqueOrThrow({ where: { id: requester.id } }),
      peer.id,
    );
    emitToUser(peer.id, {
      kind: "task.received",
      task: serializeTask(task, requesterProfile),
    });
    emitToUser(requester.id, { kind: "task.updated", taskId, status: "awaiting_approval" });
    await notifyPendingApprover(task, { kind: "initial", actorNickname: requesterProfile.nickname });
    await recordAudit(db, {
      actorUserId: requester.id,
      subjectUserId: peer.id,
      action: "task.request",
      resourceType: "task",
      resourceId: taskId,
    });
    reply.code(201);
    return { task: await serializeFor(task, requester.id), message: dto, duplicate: false };
  });

  app.get("/v1/tasks", async (request) => {
    const viewer = requireAuth(request);
    const query = request.query as { role?: string; status?: string; limit?: string };
    const role = query.role === "owner" || query.role === "requester" ? query.role : "all";
    if (query.status && !TASK_STATUSES.includes(query.status as TaskStatus)) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "无效的任务状态");
    }
    const limit = query.limit ? Number.parseInt(query.limit, 10) : 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "limit 必须在 1 到 100 之间");
    }
    await expireStaleTasks();
    const roleFilter =
      role === "owner"
        ? { ownerUserId: viewer.id }
        : role === "requester"
          ? { requesterUserId: viewer.id }
          : { OR: [{ ownerUserId: viewer.id }, { requesterUserId: viewer.id }] };
    const tasks = await db.task.findMany({
      where: { ...roleFilter, ...(query.status ? { status: query.status } : {}) },
      include: taskInclude,
      orderBy: { createdAt: "desc" },
      take: limit,
    });
    return Promise.all(tasks.map((task) => serializeFor(task, viewer.id)));
  });

  app.get("/v1/tasks/:taskId", async (request) => {
    const viewer = requireAuth(request);
    const params = request.params as { taskId?: string };
    const task = await getParticipantTask(params.taskId ?? "", viewer.id);
    const events = await db.taskEvent.findMany({
      where: { taskId: task.id },
      orderBy: { createdAt: "asc" },
    });
    return {
      task: await serializeFor(task, viewer.id),
      events: events.map((event) => ({
        id: event.id,
        taskId: event.taskId,
        type: event.type,
        actorUserId: event.actorUserId,
        detail: event.detail,
        createdAt: event.createdAt.toISOString(),
      })),
    };
  });

  app.post("/v1/tasks/:taskId/approval", async (request) => {
    const viewer = requireAuth(request);
    const params = request.params as { taskId?: string };
    const body = request.body as { decision?: string; note?: string };
    if (body.decision !== "approve" && body.decision !== "deny") {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "decision 必须为 approve 或 deny");
    }
    if (body.note !== undefined && (typeof body.note !== "string" || body.note.length > 500)) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "审批备注不能超过 500 字符");
    }
    const existing = await loadTask(params.taskId ?? "");
    if (!existing || (existing.ownerUserId !== viewer.id && existing.requesterUserId !== viewer.id)) {
      throw new AppError(404, ERROR_CODES.TASK_NOT_FOUND, "任务不存在");
    }
    // 不在该任务审批链中的参与者（例如 owner_only 策略下的发起人）无权审批，按原有语义返回 404。
    const isApprover =
      existing.ownerUserId === viewer.id ||
      (existing.approvalSteps ?? []).some((step) => step.approverUserId === viewer.id);
    if (!isApprover) {
      throw new AppError(404, ERROR_CODES.TASK_NOT_FOUND, "任务不存在");
    }
    const updated = await approveTask(existing.id, viewer.id, body.decision, body.note);
    return { task: await serializeFor(updated, viewer.id) };
  });

  app.post("/v1/tasks/:taskId/cancel", async (request) => {
    const viewer = requireAuth(request);
    const params = request.params as { taskId?: string };
    const updated = await cancelTask(params.taskId ?? "", viewer.id);
    return { task: await serializeFor(updated, viewer.id) };
  });

  app.get("/v1/tasks/:taskId/events", async (request) => {
    const viewer = requireAuth(request);
    const params = request.params as { taskId?: string };
    const task = await getParticipantTask(params.taskId ?? "", viewer.id);
    const events = await db.taskEvent.findMany({
      where: { taskId: task.id },
      orderBy: { createdAt: "asc" },
    });
    return events.map((event) => ({
      id: event.id,
      taskId: event.taskId,
      type: event.type,
      actorUserId: event.actorUserId,
      detail: event.detail,
      createdAt: event.createdAt.toISOString(),
    }));
  });

  /** 任务重试：创建新的 attempt（新任务消息 + 新审批），原任务终态保持不变，不静默重复执行副作用命令。 */
  app.post("/v1/tasks/:taskId/retry", async (request, reply) => {
    const viewer = requireAuth(request);
    const params = request.params as { taskId?: string };
    const body = request.body as { clientMessageId?: string };
    const original = await loadTask(params.taskId ?? "");
    if (!original || (original.requesterUserId !== viewer.id && original.ownerUserId !== viewer.id)) {
      throw new AppError(404, ERROR_CODES.TASK_NOT_FOUND, "任务不存在");
    }
    if (original.requesterUserId !== viewer.id) {
      throw new AppError(403, ERROR_CODES.PERMISSION_DENIED, "只有任务发起人可以重试任务");
    }
    const clientMessageId = body.clientMessageId?.trim() ?? "";
    if (!clientMessageId || clientMessageId.length > 128) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "clientMessageId 必填且不超过 128 字符");
    }
    const previous = await expireTaskIfNeeded(original);
    if (!["failed", "cancelled", "expired"].includes(previous.status)) {
      throw new AppError(409, ERROR_CODES.TASK_NOT_RETRYABLE, "仅失败、已取消或已过期的任务可以重试");
    }
    const retryConversation = await db.conversation.findUnique({
      where: { id: previous.conversationId },
      select: { type: true, dissolvedAt: true },
    });
    if (!retryConversation || retryConversation.dissolvedAt) {
      throw new AppError(404, ERROR_CODES.CONVERSATION_NOT_FOUND, "会话不存在");
    }
    if (retryConversation.type !== "direct") {
      throw new AppError(400, ERROR_CODES.MESSAGE_TYPE_NOT_ALLOWED, "群聊暂不支持任务请求重试");
    }
    if (!consume(`task-create:${viewer.id}`, 30, 60 * 1000)) {
      throw new AppError(429, ERROR_CODES.RATE_LIMITED, "任务请求过于频繁，请稍后再试");
    }

    const duplicate = await db.message.findUnique({
      where: {
        conversationId_senderUserId_clientMessageId: {
          conversationId: previous.conversationId,
          senderUserId: viewer.id,
          clientMessageId,
        },
      },
      include: {
        targetAgent: { select: { displayName: true } },
        task: { include: taskInclude },
      },
    });
    if (duplicate) {
      if (!duplicate.task) {
        throw new AppError(409, ERROR_CODES.MESSAGE_DUPLICATE, "clientMessageId 已被其他消息占用");
      }
      const seen = await expireTaskIfNeeded(duplicate.task);
      return {
        task: await serializeFor(seen, viewer.id),
        message: toMessageDTO(duplicate),
        duplicate: true,
      };
    }

    const peer = await db.user.findUnique({ where: { id: previous.ownerUserId } });
    if (!peer || peer.deletedAt || peer.status !== "active") {
      throw new AppError(403, ERROR_CODES.FRIEND_REQUIRED, "好友关系已不存在");
    }
    if (await hasBlockBetween(viewer.id, peer.id)) {
      throw new AppError(403, ERROR_CODES.USER_BLOCKED, "无法向该用户重试任务请求");
    }
    if (!(await areFriends(viewer.id, peer.id))) {
      throw new AppError(403, ERROR_CODES.FRIEND_REQUIRED, "好友关系已不存在");
    }
    const agent = await db.agent.findUnique({ where: { id: previous.agentId } });
    if (!agent || agent.userId !== peer.id || agent.status === "deleted") {
      throw new AppError(404, ERROR_CODES.AGENT_NOT_FOUND, "目标 Agent 不存在");
    }
    const permission = await db.agentPermission.findFirst({
      where: { agentId: agent.id, granteeUserId: viewer.id, revokedAt: null },
    });
    if (!permission) {
      throw new AppError(403, ERROR_CODES.AGENT_NOT_SHARED, "该 Agent 未分享给你");
    }
    const allowedTypes = JSON.parse(permission.allowedTypes) as string[];
    if (!allowedTypes.includes("task_request")) {
      await recordAudit(db, {
        actorUserId: viewer.id,
        subjectUserId: peer.id,
        action: "task.retry",
        resourceType: "agent",
        resourceId: agent.id,
        decision: "deny",
        detail: "task capability not granted",
      });
      throw new AppError(403, ERROR_CODES.MESSAGE_TYPE_NOT_ALLOWED, "该 Agent 未被授权接收任务请求");
    }

    const nextAttempt = previous.attemptNumber + 1;
    let newTaskId: string;
    try {
      newTaskId = await db.$transaction(async (tx) => {
        const lastMessage = await tx.message.findFirst({
          where: { conversationId: previous.conversationId },
          orderBy: { sequence: "desc" },
          select: { sequence: true },
        });
        const message = await tx.message.create({
          data: {
            conversationId: previous.conversationId,
            sequence: (lastMessage?.sequence ?? 0) + 1,
            senderUserId: viewer.id,
            recipientUserId: peer.id,
            targetAgentId: agent.id,
            type: "task_request",
            body: previous.goal,
            clientMessageId,
            deliveryState: "awaiting_approval",
          },
        });
        await tx.conversation.update({
          where: { id: previous.conversationId },
          data: { lastMessageAt: message.createdAt },
        });
        const expiresAt = new Date(Date.now() + TASK_TTL_MS);
        const task = await tx.task.create({
          data: {
            messageId: message.id,
            conversationId: previous.conversationId,
            requesterUserId: previous.requesterUserId,
            ownerUserId: previous.ownerUserId,
            agentId: previous.agentId,
            status: "awaiting_approval",
            goal: previous.goal,
            scopeJson: previous.scopeJson,
            attemptNumber: nextAttempt,
            retryOfTaskId: previous.id,
            expiresAt,
          },
        });
        const retryScope = JSON.parse(previous.scopeJson) as TaskScope;
        const retrySteps = buildApprovalSteps(
          agent.approvalPolicy,
          retryScope,
          previous.requesterUserId,
          previous.ownerUserId,
          expiresAt,
        );
        await tx.taskApprovalStep.createMany({
          data: retrySteps.map((step) => ({ ...step, taskId: task.id })),
        });
        await tx.taskApproval.create({
          data: {
            taskId: task.id,
            approverUserId: previous.ownerUserId,
            requestedScope: previous.scopeJson,
            expiresAt,
          },
        });
        await tx.taskEvent.create({
          data: { taskId: task.id, type: "requested", actorUserId: viewer.id },
        });
        await tx.taskEvent.create({
          data: {
            taskId: task.id,
            type: "retry",
            actorUserId: viewer.id,
            detail: `retry_of=${previous.id};attempt=${nextAttempt}`,
          },
        });
        return task.id;
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        const existing = await db.message.findUnique({
          where: {
            conversationId_senderUserId_clientMessageId: {
              conversationId: previous.conversationId,
              senderUserId: viewer.id,
              clientMessageId,
            },
          },
          include: {
            targetAgent: { select: { displayName: true } },
            task: { include: taskInclude },
          },
        });
        if (existing?.task) {
          return {
            task: await serializeFor(existing.task, viewer.id),
            message: toMessageDTO(existing),
            duplicate: true,
          };
        }
      }
      throw error;
    }

    const createdTask = await db.task.findUniqueOrThrow({ where: { id: newTaskId } });
    const fullMessage = await db.message.findUniqueOrThrow({
      where: { id: createdTask.messageId },
      include: { targetAgent: { select: { displayName: true } } },
    });
    const dto = toMessageDTO(fullMessage);
    emitToUser(viewer.id, { kind: "conversation.message", conversationId: previous.conversationId, message: dto });
    emitToUser(peer.id, { kind: "conversation.message", conversationId: previous.conversationId, message: dto });

    const task = (await loadTask(newTaskId))!;
    const requesterProfile = await toProfileForViewer(
      await db.user.findUniqueOrThrow({ where: { id: viewer.id } }),
      peer.id,
    );
    emitToUser(peer.id, { kind: "task.received", task: serializeTask(task, requesterProfile) });
    emitToUser(viewer.id, { kind: "task.updated", taskId: newTaskId, status: "awaiting_approval" });
    await notifyPendingApprover(task, {
      kind: "retry",
      actorNickname: requesterProfile.nickname,
      attemptNumber: nextAttempt,
    });
    await recordAudit(db, {
      actorUserId: viewer.id,
      subjectUserId: peer.id,
      action: "task.retry",
      resourceType: "task",
      resourceId: newTaskId,
      detail: `retry_of=${previous.id};attempt=${nextAttempt}`,
    });
    reply.code(201);
    return { task: await serializeFor(task, viewer.id), message: dto, duplicate: false };
  });

  /** Gateway 使用设备凭证上传任务产物（仅已进入 queued/processing 的任务可写入）。 */
  app.post("/v1/tasks/:taskId/artifacts", { bodyLimit: 8 * 1024 * 1024 }, async (request, reply) => {
    const device = await authenticateDeviceToken(bearerToken(request.headers.authorization));
    if (!consume(`task-artifact:${device.id}`, 120, 60 * 1000)) {
      throw new AppError(429, ERROR_CODES.RATE_LIMITED, "产物上传过于频繁，请稍后再试");
    }
    const params = request.params as { taskId?: string };
    const loaded = await loadTask(params.taskId ?? "");
    if (!loaded) {
      throw new AppError(404, ERROR_CODES.TASK_NOT_FOUND, "任务不存在");
    }
    const agent = await db.agent.findUnique({ where: { id: loaded.agentId } });
    if (!agent || agent.deviceId !== device.id) {
      throw new AppError(404, ERROR_CODES.TASK_NOT_FOUND, "任务不存在");
    }
    const task = await expireTaskIfNeeded(loaded);
    if (task.status === "awaiting_approval") {
      throw new AppError(409, ERROR_CODES.APPROVAL_REQUIRED, "任务尚未获得审批，不能上传产物");
    }
    if (task.status !== "queued" && task.status !== "processing") {
      throw new AppError(409, ERROR_CODES.VALIDATION_ERROR, "任务已结束，不能上传产物");
    }
    const body = request.body as {
      fileName?: string;
      mimeType?: string;
      dataBase64?: string;
    };
    const fileName = sanitizeFileName(body.fileName);
    const mimeType = assertAllowedMimeType(body.mimeType);
    const data = decodeBase64Strict(body.dataBase64, MAX_ATTACHMENT_BYTES);
    const artifact = await addTaskArtifact({ task, deviceId: device.id, fileName, mimeType, data });
    emitToUser(task.requesterUserId, { kind: "task.updated", taskId: task.id, status: task.status as TaskStatus });
    emitToUser(task.ownerUserId, { kind: "task.updated", taskId: task.id, status: task.status as TaskStatus });
    reply.code(201);
    return artifact;
  });

  /** 下载任务产物：仅任务双方可访问，且好友关系存续、未被拉黑。 */
  app.get("/v1/tasks/:taskId/artifacts/:artifactId", async (request, reply) => {
    const viewer = requireAuth(request);
    const params = request.params as { taskId?: string; artifactId?: string };
    const task = await getParticipantTask(params.taskId ?? "", viewer.id);
    if (task.requesterUserId !== task.ownerUserId) {
      if (await hasBlockBetween(task.requesterUserId, task.ownerUserId)) {
        throw new AppError(403, ERROR_CODES.USER_BLOCKED, "当前关系状态无法访问该产物");
      }
      if (!(await areFriends(task.requesterUserId, task.ownerUserId))) {
        throw new AppError(403, ERROR_CODES.FRIEND_REQUIRED, "仅好友关系存续期间可以访问任务产物");
      }
    }
    const artifact = await db.taskArtifact.findUnique({
      where: { id: params.artifactId ?? "" },
    });
    if (!artifact || artifact.taskId !== task.id) {
      throw new AppError(404, ERROR_CODES.VALIDATION_ERROR, "产物不存在");
    }
    let content: Buffer;
    try {
      content = await readObject(artifact.storageKey);
    } catch {
      throw new AppError(404, ERROR_CODES.VALIDATION_ERROR, "产物文件已不可用");
    }
    reply
      .header("Content-Type", artifact.mimeType)
      .header("Content-Length", String(content.length))
      .header("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(artifact.fileName)}`)
      .header("X-Content-Type-Options", "nosniff")
      .header("Cache-Control", "private, no-store");
    return reply.send(content);
  });
}
