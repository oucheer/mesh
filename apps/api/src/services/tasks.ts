import { Prisma } from "@prisma/client";
import {
  ERROR_CODES,
  type DeliveryState,
  type MessageDTO,
  type TaskApprovalDTO,
  type TaskDTO,
  type TaskEventDTO,
  type TaskScope,
  type TaskStatus,
  type UserProfile,
} from "@mesh/contracts";
import { db } from "../db.js";
import { AppError } from "../errors.js";
import { recordAudit } from "./audit.js";
import { createNotification } from "./notifications.js";
import { emitToUser, getDeviceSocket } from "./realtime.js";
import { parseStoredApprovalPolicy, resolveApprovalRoles } from "./approval-policy.js";

const MAX_RESULT_LENGTH = 8000;
const MAX_TASK_UPDATE_LENGTH = 8000;

export const taskInclude = Prisma.validator<Prisma.TaskInclude>()({
  agent: { select: { displayName: true } },
  approvals: true,
  artifacts: true,
  approvalSteps: { orderBy: { step: "asc" } },
});

export type TaskWithRelations = Prisma.TaskGetPayload<{ include: typeof taskInclude }>;

type MessageRow = {
  id: string;
  conversationId: string;
  sequence: number;
  senderUserId: string;
  recipientUserId: string | null;
  targetAgentId: string | null;
  targetAgent: { displayName: string } | null;
  type: string;
  body: string;
  deliveryState: string;
  correlationId: string | null;
  recalledAt: Date | null;
  createdAt: Date;
};

export function toMessageDTO(message: MessageRow): MessageDTO {
  return {
    id: message.id,
    conversationId: message.conversationId,
    sequence: message.sequence,
    senderUserId: message.senderUserId,
    recipientUserId: message.recipientUserId,
    targetAgentId: message.targetAgentId,
    targetAgentName: message.targetAgent?.displayName ?? null,
    type: message.type as MessageDTO["type"],
    body: message.body,
    deliveryState: message.deliveryState as DeliveryState,
    correlationId: message.correlationId,
    recalledAt: message.recalledAt?.toISOString() ?? null,
    attachment: null,
    attachments: [],
    createdAt: message.createdAt.toISOString(),
  };
}

function toStepDTO(step: TaskWithRelations["approvalSteps"][number]): TaskApprovalDTO {
  return {
    id: step.id,
    step: step.step,
    approverUserId: step.approverUserId,
    approverRole: step.approverRole as TaskApprovalDTO["approverRole"],
    decision: (step.decision as TaskApprovalDTO["decision"]) ?? null,
    decisionNote: step.decisionNote,
    decidedAt: step.decidedAt?.toISOString() ?? null,
    expiresAt: step.expiresAt.toISOString(),
  };
}

/** 旧任务没有步骤记录时，退回到原有单级审批记录（所有者审批）。 */
function legacyApprovalDTO(task: TaskWithRelations): TaskApprovalDTO | null {
  const approval = task.approvals[0];
  if (!approval) return null;
  return {
    id: approval.id,
    step: 1,
    approverUserId: task.ownerUserId,
    approverRole: "owner",
    decision: (approval.decision as TaskApprovalDTO["decision"]) ?? null,
    decisionNote: approval.decisionNote,
    decidedAt: approval.decidedAt?.toISOString() ?? null,
    expiresAt: approval.expiresAt.toISOString(),
  };
}

export function approvalStepsOf(task: TaskWithRelations): TaskApprovalDTO[] {
  if (task.approvalSteps && task.approvalSteps.length > 0) {
    return task.approvalSteps.map(toStepDTO);
  }
  const legacy = legacyApprovalDTO(task);
  return legacy ? [legacy] : [];
}

/** 当前待决步骤：按 step 升序第一个尚未决策的步骤；没有则为 null。 */
export function pendingApprovalStep(task: TaskWithRelations): TaskApprovalDTO | null {
  return approvalStepsOf(task).find((step) => step.decision === null) ?? null;
}

export interface ApprovalStepInput {
  step: number;
  approverUserId: string;
  approverRole: "requester" | "owner";
  requestedScope: string;
  expiresAt: Date;
}

/** 按 Agent 审批策略与任务 scope 生成审批步骤（发起人确认优先级高于所有者批准）。 */
export function buildApprovalSteps(
  approvalPolicyJson: string,
  scope: TaskScope,
  requesterUserId: string,
  ownerUserId: string,
  expiresAt: Date,
): ApprovalStepInput[] {
  const policy = parseStoredApprovalPolicy(approvalPolicyJson);
  const roles = resolveApprovalRoles(policy, scope);
  return roles.map((role, index) => ({
    step: index + 1,
    approverUserId: role === "requester" ? requesterUserId : ownerUserId,
    approverRole: role,
    requestedScope: JSON.stringify(scope),
    expiresAt,
  }));
}

export function serializeTask(task: TaskWithRelations, peer?: UserProfile | null): TaskDTO {
  const approvals = approvalStepsOf(task);
  const ownerStep = approvals.find((step) => step.approverRole === "owner") ?? approvals[0] ?? null;
  return {
    id: task.id,
    conversationId: task.conversationId,
    messageId: task.messageId,
    requesterUserId: task.requesterUserId,
    ownerUserId: task.ownerUserId,
    agentId: task.agentId,
    agentName: task.agent.displayName,
    status: task.status as TaskStatus,
    goal: task.goal,
    scope: JSON.parse(task.scopeJson) as TaskScope,
    approval: ownerStep,
    approvals,
    resultBody: task.resultBody,
    errorCode: task.errorCode,
    attemptNumber: task.attemptNumber,
    retryOfTaskId: task.retryOfTaskId,
    artifacts: (task.artifacts ?? []).map((artifact) => ({
      id: artifact.id,
      fileName: artifact.fileName,
      mimeType: artifact.mimeType,
      sizeBytes: artifact.sizeBytes,
      createdAt: artifact.createdAt.toISOString(),
    })),
    createdAt: task.createdAt.toISOString(),
    updatedAt: task.updatedAt.toISOString(),
    expiresAt: task.expiresAt.toISOString(),
    startedAt: task.startedAt?.toISOString() ?? null,
    finishedAt: task.finishedAt?.toISOString() ?? null,
    peer: peer ?? null,
  };
}

export function toTaskEventDTO(event: {
  id: string;
  taskId: string;
  type: string;
  actorUserId: string | null;
  detail: string | null;
  createdAt: Date;
}): TaskEventDTO {
  return {
    id: event.id,
    taskId: event.taskId,
    type: event.type,
    actorUserId: event.actorUserId,
    detail: event.detail,
    createdAt: event.createdAt.toISOString(),
  };
}

const TERMINAL_STATUSES: TaskStatus[] = [
  "completed",
  "failed",
  "rejected",
  "cancelled",
  "expired",
];

export function isTerminalStatus(status: string): boolean {
  return TERMINAL_STATUSES.includes(status as TaskStatus);
}

export function loadTask(taskId: string): Promise<TaskWithRelations | null> {
  return db.task.findUnique({
    where: { id: taskId },
    include: taskInclude,
  });
}

async function addTaskEvent(
  taskId: string,
  type: string,
  actorUserId?: string | null,
  detail?: string | null,
): Promise<void> {
  await db.taskEvent.create({
    data: { taskId, type, actorUserId: actorUserId ?? null, detail: detail ?? null },
  });
}

async function emitMessageState(task: TaskWithRelations, deliveryState: DeliveryState): Promise<void> {
  await db.message.update({
    where: { id: task.messageId },
    data: { deliveryState },
  });
  emitToUser(task.requesterUserId, {
    kind: "message.state",
    messageId: task.messageId,
    conversationId: task.conversationId,
    deliveryState,
  });
  emitToUser(task.ownerUserId, {
    kind: "message.state",
    messageId: task.messageId,
    conversationId: task.conversationId,
    deliveryState,
  });
}

async function emitTaskUpdated(task: TaskWithRelations): Promise<void> {
  const event = { kind: "task.updated" as const, taskId: task.id, status: task.status as TaskStatus };
  emitToUser(task.requesterUserId, event);
  emitToUser(task.ownerUserId, event);
}

async function appendTaskUpdateMessage(task: TaskWithRelations, body: string, deliveryState: TaskStatus): Promise<void> {
  const text = body.trim().slice(0, MAX_TASK_UPDATE_LENGTH);
  if (!text) return;
  const created = await db.$transaction(async (tx) => {
    const lastMessage = await tx.message.findFirst({
      where: { conversationId: task.conversationId },
      orderBy: { sequence: "desc" },
      select: { sequence: true },
    });
    const message = await tx.message.create({
      data: {
        conversationId: task.conversationId,
        sequence: (lastMessage?.sequence ?? 0) + 1,
        senderUserId: task.ownerUserId,
        recipientUserId: task.requesterUserId,
        targetAgentId: task.agentId,
        type: "task_update",
        body: text,
        deliveryState: deliveryState === "completed" ? "completed" : deliveryState === "failed" ? "failed" : deliveryState === "cancelled" ? "cancelled" : deliveryState === "expired" ? "expired" : "rejected",
        correlationId: task.id,
      },
      include: { targetAgent: { select: { displayName: true } } },
    });
    await tx.conversation.update({
      where: { id: task.conversationId },
      data: { lastMessageAt: message.createdAt },
    });
    return message;
  });
  const dto = toMessageDTO(created);
  emitToUser(task.requesterUserId, {
    kind: "conversation.message",
    conversationId: task.conversationId,
    message: dto,
  });
  emitToUser(task.ownerUserId, {
    kind: "conversation.message",
    conversationId: task.conversationId,
    message: dto,
  });
}

function notifyTaskUpdate(task: TaskWithRelations, type: string, title: string, body: string): Promise<void> {
  return createNotification({
    userId: task.requesterUserId,
    type,
    title,
    body,
    resourceType: "task",
    resourceId: task.id,
  });
}

function approvalToolText(tool: string): string {
  if (tool === "read_files") return "读取指定路径文件";
  if (tool === "shell") return "执行命令";
  return tool;
}

/** 通知当前待决步骤的审批人：轮到自己时才发送对应通知。 */
export async function notifyPendingApprover(
  task: TaskWithRelations,
  options: {
    kind: "initial" | "retry" | "after_requester_confirm" | "next";
    actorNickname?: string;
    attemptNumber?: number;
  } = { kind: "initial" },
): Promise<void> {
  const pending = pendingApprovalStep(task);
  if (!pending) return;
  const actor = options.actorNickname ?? "对方";
  const goal = task.goal.slice(0, 60);
  const tools = (JSON.parse(task.scopeJson) as TaskScope).tools;
  const toolText = tools.map(approvalToolText).join("、") || "无显式工具";
  if (pending.approverRole === "owner") {
    let title = "收到任务审批请求";
    let body = `${actor} 请求 ${task.agent.displayName} 执行任务：「${goal}」。请前往任务中心审批。`;
    if (options.kind === "retry") {
      title = "收到任务重试审批请求";
      body = `${actor} 请求重试任务（第 ${options.attemptNumber ?? task.attemptNumber} 次尝试）：「${goal}」。请前往任务中心审批。`;
    } else if (options.kind === "after_requester_confirm") {
      body = `${actor} 已确认为任务「${goal}」的目标与范围（${toolText}），请审批后交由 ${task.agent.displayName} 执行。`;
    } else if (options.kind === "next") {
      body = `${actor} 已确认上一步审批，请继续审批任务「${goal}」。`;
    }
    await createNotification({
      userId: pending.approverUserId,
      type: "task_approval_requested",
      title,
      body,
      resourceType: "task",
      resourceId: task.id,
    });
    return;
  }
  await createNotification({
    userId: pending.approverUserId,
    type: "task_confirmation_requested",
    title: "请确认高风险任务请求",
    body: `按 ${task.agent.displayName} 的审批策略，该任务涉及 ${toolText}，需你作为发起人先确认目标与范围，再由所有者批准。请前往任务中心确认。`,
    resourceType: "task",
    resourceId: task.id,
  });
}

async function expireTask(task: TaskWithRelations, reason: string): Promise<TaskWithRelations> {
  const now = new Date();
  const updated = await db.task.update({
    where: { id: task.id },
    data: { status: "expired", finishedAt: now },
    include: taskInclude,
  });
  await emitMessageState(updated, "expired");
  await addTaskEvent(updated.id, "expired", null, reason);
  await appendTaskUpdateMessage(updated, "任务已过期：未在有效期内完成审批或执行。", "expired");
  await recordAudit(db, {
    actorUserId: null,
    subjectUserId: updated.requesterUserId,
    action: "task.expire",
    resourceType: "task",
    resourceId: updated.id,
    detail: reason,
  });
  if (task.status === "processing") {
    const agent = await db.agent.findUnique({ where: { id: updated.agentId } });
    const socket = agent?.deviceId ? getDeviceSocket(agent.deviceId) : undefined;
    socket?.send(JSON.stringify({ kind: "cancel_task", taskId: updated.id }));
  }
  await notifyTaskUpdate(updated, "task_expired", "任务已过期", `任务「${updated.goal.slice(0, 60)}」已超过有效期。`);
  await emitTaskUpdated(updated);
  return updated;
}

/** 惰性过期：读取/审批/取消/投递时触发，避免依赖常驻定时器。 */
export async function expireTaskIfNeeded(task: TaskWithRelations): Promise<TaskWithRelations> {
  if (isTerminalStatus(task.status)) return task;
  const now = Date.now();
  if (task.status === "awaiting_approval") {
    const pending = pendingApprovalStep(task);
    if (pending && new Date(pending.expiresAt).getTime() <= now) {
      return expireTask(task, "approval_timeout");
    }
    if (task.expiresAt.getTime() <= now) {
      return expireTask(task, "task_timeout");
    }
  }
  if ((task.status === "queued" || task.status === "processing") && task.expiresAt.getTime() <= now) {
    return expireTask(task, "task_timeout");
  }
  return task;
}

export async function expireStaleTasks(): Promise<void> {
  const now = Date.now();
  const candidates = await db.task.findMany({
    where: { status: { in: ["awaiting_approval", "queued", "processing"] } },
    include: taskInclude,
  });
  for (const task of candidates) {
    const pending = pendingApprovalStep(task);
    const approvalExpired =
      task.status === "awaiting_approval" && pending !== null && new Date(pending.expiresAt).getTime() <= now;
    const expired =
      (task.status === "awaiting_approval" && (approvalExpired || task.expiresAt.getTime() <= now)) ||
      ((task.status === "queued" || task.status === "processing") && task.expiresAt.getTime() <= now);
    if (expired) await expireTask(task, "timeout");
  }
}

async function completeTask(task: TaskWithRelations, resultBody: string): Promise<TaskWithRelations> {
  const body = resultBody.trim().slice(0, MAX_RESULT_LENGTH) || "任务已完成，但没有返回文本结果。";
  const now = new Date();
  const updated = await db.task.update({
    where: { id: task.id },
    data: { status: "completed", resultBody: body, errorCode: null, finishedAt: now },
    include: taskInclude,
  });
  await emitMessageState(updated, "completed");
  await addTaskEvent(updated.id, "completed", null, null);
  await appendTaskUpdateMessage(updated, `任务已完成：${body}`, "completed");
  await recordAudit(db, {
    actorUserId: null,
    subjectUserId: updated.requesterUserId,
    action: "task.complete",
    resourceType: "task",
    resourceId: updated.id,
  });
  await notifyTaskUpdate(
    updated,
    "task_completed",
    "任务已完成",
    `${updated.agent.displayName} 已完成任务「${updated.goal.slice(0, 60)}」。`,
  );
  await emitTaskUpdated(updated);
  return updated;
}

async function failTask(task: TaskWithRelations, errorCode: string | undefined): Promise<TaskWithRelations> {
  const code = (errorCode ?? "TASK_FAILED").slice(0, 64);
  const now = new Date();
  const updated = await db.task.update({
    where: { id: task.id },
    data: { status: "failed", errorCode: code, finishedAt: now },
    include: taskInclude,
  });
  await emitMessageState(updated, "failed");
  await addTaskEvent(updated.id, "failed", null, code);
  await appendTaskUpdateMessage(updated, `任务执行失败（${code}）。`, "failed");
  await recordAudit(db, {
    actorUserId: null,
    subjectUserId: updated.requesterUserId,
    action: "task.fail",
    resourceType: "task",
    resourceId: updated.id,
    detail: code,
  });
  await notifyTaskUpdate(
    updated,
    "task_failed",
    "任务执行失败",
    `${updated.agent.displayName} 执行任务「${updated.goal.slice(0, 60)}」失败：${code}`,
  );
  await emitTaskUpdated(updated);
  return updated;
}

async function cancelTaskRecord(
  task: TaskWithRelations,
  actorUserId: string | null,
  reason: string,
  fromGateway = false,
): Promise<TaskWithRelations> {
  const now = new Date();
  const updated = await db.task.update({
    where: { id: task.id },
    data: { status: "cancelled", finishedAt: now },
    include: taskInclude,
  });
  await emitMessageState(updated, "cancelled");
  await addTaskEvent(updated.id, "cancelled", actorUserId, reason);
  await appendTaskUpdateMessage(updated, fromGateway ? "任务已被 Gateway 取消。" : "任务已取消。", "cancelled");
  await recordAudit(db, {
    actorUserId,
    subjectUserId: updated.requesterUserId,
    action: "task.cancel",
    resourceType: "task",
    resourceId: updated.id,
    decision: "allow",
    detail: fromGateway ? `gateway_cancelled:${reason}` : reason,
  });
  await createNotification({
    userId: updated.requesterUserId,
    type: "task_cancelled",
    title: "任务已取消",
    body: `任务「${updated.goal.slice(0, 60)}」已取消。`,
    resourceType: "task",
    resourceId: updated.id,
  });
  await emitTaskUpdated(updated);
  return updated;
}

export async function deliverTask(taskId: string): Promise<void> {
  const loaded = await loadTask(taskId);
  if (!loaded) return;
  const task = await expireTaskIfNeeded(loaded);
  if (task.status !== "queued") return;
  const agent = await db.agent.findUnique({ where: { id: task.agentId } });
  if (!agent || agent.status === "deleted") {
    await failTask(task, ERROR_CODES.PROVIDER_NOT_AVAILABLE);
    return;
  }
  if (agent.provider === "echo") {
    const started = await startTaskProcessing(task);
    await completeTask(
      started,
      `Echo 演示 Adapter 已回显任务目标（未执行任何本地工具或文件操作）：${task.goal}`,
    );
    return;
  }
  const socket = agent.deviceId ? getDeviceSocket(agent.deviceId) : undefined;
  if (!socket) return; // 保持 queued，Gateway 重连后补投。
  const dispatched = await db.taskEvent.findFirst({
    where: { taskId: task.id, type: "dispatched" },
    select: { id: true },
  });
  if (!dispatched) await addTaskEvent(task.id, "dispatched", null, null);
  socket.send(JSON.stringify({
    kind: "deliver_task",
    taskId: task.id,
    conversationId: task.conversationId,
    agentId: task.agentId,
    goal: task.goal,
    scope: JSON.parse(task.scopeJson) as TaskScope,
    expiresAt: task.expiresAt.toISOString(),
  }));
}

export async function deliverPendingTasks(deviceId: string): Promise<void> {
  const pending = await db.task.findMany({
    where: { status: "queued", agent: { deviceId, status: { not: "deleted" } } },
    orderBy: { createdAt: "asc" },
    select: { id: true },
  });
  for (const task of pending) {
    await deliverTask(task.id);
  }
}

async function startTaskProcessing(task: TaskWithRelations): Promise<TaskWithRelations> {
  await db.task.update({ where: { id: task.id }, data: { status: "processing", startedAt: new Date() } });
  await emitMessageState(task, "processing");
  await addTaskEvent(task.id, "processing", null, null);
  await recordAudit(db, {
    actorUserId: null,
    subjectUserId: task.requesterUserId,
    action: "task.start",
    resourceType: "task",
    resourceId: task.id,
  });
  const updated = { ...task, status: "processing" };
  await emitTaskUpdated(updated);
  return updated;
}

/** 处理 Gateway 上报的任务事件；严格校验设备归属与状态迁移合法性。 */
export async function handleGatewayTaskUpdate(
  deviceId: string,
  event: {
    taskId: string;
    agentId: string;
    state: "processing" | "completed" | "failed" | "cancelled";
    resultBody?: string;
    errorCode?: string;
  },
): Promise<boolean> {
  const loaded = await loadTask(event.taskId);
  if (!loaded) return false;
  const agent = await db.agent.findUnique({ where: { id: loaded.agentId } });
  if (!agent || agent.id !== event.agentId || agent.deviceId !== deviceId) {
    await recordAudit(db, {
      actorUserId: loaded.ownerUserId,
      subjectUserId: loaded.requesterUserId,
      action: "task.update",
      resourceType: "task",
      resourceId: loaded.id,
      decision: "deny",
      detail: "device or agent mismatch",
    });
    return false;
  }
  if (isTerminalStatus(loaded.status)) return false;
  // 未经所有者审批的任务绝不允许被 Gateway 推进为执行/完成状态。
  if (loaded.status === "awaiting_approval") {
    await recordAudit(db, {
      actorUserId: null,
      subjectUserId: loaded.requesterUserId,
      action: "task.update",
      resourceType: "task",
      resourceId: loaded.id,
      decision: "deny",
      detail: "approval required",
    });
    return false;
  }
  const task = await expireTaskIfNeeded(loaded);
  if (task.status !== "queued" && task.status !== "processing") return false;

  if (event.state === "processing") {
    if (task.status !== "queued") return true; // 重复 processing 事件按幂等忽略
    await startTaskProcessing(task);
    return true;
  }
  if (event.state === "completed") {
    await completeTask(task, event.resultBody ?? "");
    return true;
  }
  if (event.state === "failed") {
    await failTask(task, event.errorCode);
    return true;
  }
  if (event.state === "cancelled") {
    await cancelTaskRecord(task, null, event.errorCode ?? "gateway_cancelled", true);
    return true;
  }
  return false;
}

export async function approveTask(
  taskId: string,
  actorUserId: string,
  decision: "approve" | "deny",
  note?: string,
): Promise<TaskWithRelations> {
  const loaded = await loadTask(taskId);
  if (!loaded || (loaded.requesterUserId !== actorUserId && loaded.ownerUserId !== actorUserId)) {
    throw new AppError(404, ERROR_CODES.TASK_NOT_FOUND, "任务不存在");
  }
  const task = await expireTaskIfNeeded(loaded);
  if (task.status === "expired") {
    throw new AppError(410, ERROR_CODES.TASK_EXPIRED, "任务已过期");
  }
  if (task.status !== "awaiting_approval") {
    throw new AppError(409, ERROR_CODES.TASK_NOT_PENDING, "任务当前状态不可审批");
  }
  const cleanNote = note?.trim().slice(0, 500) || null;
  const now = new Date();
  const description = task.goal.slice(0, 60);
  const steps = task.approvalSteps ?? [];

  // 历史任务（无步骤记录）：沿用仅所有者单级审批。
  if (steps.length === 0) {
    if (actorUserId !== task.ownerUserId) {
      throw new AppError(404, ERROR_CODES.TASK_NOT_FOUND, "任务不存在");
    }
    const approval = task.approvals[0];
    if (!approval) {
      throw new AppError(409, ERROR_CODES.TASK_NOT_PENDING, "审批记录不存在");
    }
    return decideLegacyApproval(task, approval, actorUserId, decision, cleanNote, now);
  }

  if (!steps.some((step) => step.approverUserId === actorUserId)) {
    // 非审批链成员（例如 owner_only 策略下的发起人）：与原有语义一致返回 404。
    throw new AppError(404, ERROR_CODES.TASK_NOT_FOUND, "任务不存在");
  }
  const pending = steps.find((step) => step.decision === null);
  if (!pending) {
    throw new AppError(409, ERROR_CODES.TASK_NOT_PENDING, "任务当前状态不可审批");
  }
  if (pending.approverUserId !== actorUserId) {
    const ownPending = steps.some((step) => step.approverUserId === actorUserId && step.decision === null);
    if (ownPending) {
      throw new AppError(409, ERROR_CODES.APPROVAL_STEP_PENDING, "当前审批步骤尚未轮到当前用户");
    }
    throw new AppError(409, ERROR_CODES.TASK_NOT_PENDING, "你的审批步骤已完成，任务当前状态不可审批");
  }
  const legacyApproval = task.approvals[0];

  if (decision === "deny") {
    await db.$transaction(async (tx) => {
      await tx.taskApprovalStep.update({
        where: { id: pending.id },
        data: { decision: "denied", decisionNote: cleanNote, decidedAt: now },
      });
      if (pending.approverRole === "owner" && legacyApproval) {
        await tx.taskApproval.update({
          where: { id: legacyApproval.id },
          data: { decision: "denied", decisionNote: cleanNote, decidedAt: now },
        });
      }
      await tx.task.update({
        where: { id: task.id },
        data: { status: "rejected", finishedAt: now },
      });
    });
    const rejected = (await loadTask(task.id))!;
    await emitMessageState(rejected, "rejected");
    await addTaskEvent(rejected.id, "approval_step", actorUserId, `${pending.approverRole}:step${pending.step}:denied`);
    await addTaskEvent(rejected.id, "rejected", actorUserId, cleanNote);
    await appendTaskUpdateMessage(
      rejected,
      pending.approverRole === "requester" ? "任务请求已被发起人拒绝。" : "任务请求已被拒绝。",
      "rejected",
    );
    await recordAudit(db, {
      actorUserId,
      subjectUserId: rejected.requesterUserId,
      action: "task.reject",
      resourceType: "task",
      resourceId: rejected.id,
      decision: "deny",
      detail: `step=${pending.step};role=${pending.approverRole}`,
    });
    await notifyTaskUpdate(
      rejected,
      "task_rejected",
      "任务请求被拒绝",
      `${rejected.agent.displayName} 拒绝了任务「${description}」。`,
    );
    if (pending.approverRole === "requester") {
      await createNotification({
        userId: rejected.ownerUserId,
        type: "task_rejected",
        title: "任务请求已被发起人拒绝",
        body: `发起人拒绝了任务「${description}」，该请求不会继续审批。`,
        resourceType: "task",
        resourceId: rejected.id,
      });
    }
    await emitTaskUpdated(rejected);
    return rejected;
  }

  const remaining = steps.filter((step) => step.id !== pending.id && step.decision === null);
  const isFinal = remaining.length === 0;
  await db.$transaction(async (tx) => {
    await tx.taskApprovalStep.update({
      where: { id: pending.id },
      data: { decision: "approved", decisionNote: cleanNote, decidedAt: now },
    });
    if (pending.approverRole === "owner" && legacyApproval) {
      await tx.taskApproval.update({
        where: { id: legacyApproval.id },
        data: { decision: "approved", decisionNote: cleanNote, decidedAt: now },
      });
    }
    if (isFinal) {
      await tx.task.update({
        where: { id: task.id },
        data: { status: "queued" },
      });
    }
  });
  const updated = (await loadTask(task.id))!;
  await addTaskEvent(updated.id, "approval_step", actorUserId, `${pending.approverRole}:step${pending.step}:approved`);
  await recordAudit(db, {
    actorUserId,
    subjectUserId: updated.requesterUserId,
    action: "task.approval_step",
    resourceType: "task",
    resourceId: updated.id,
    decision: "allow",
    detail: `step=${pending.step};role=${pending.approverRole};final=${isFinal}`,
  });

  if (!isFinal) {
    // 双人审批：发起人确认后任务仍处于待审批，通知下一级审批人（所有者）。
    await emitTaskUpdated(updated);
    await notifyPendingApprover(updated, {
      kind: pending.approverRole === "requester" ? "after_requester_confirm" : "next",
    });
    return updated;
  }

  await emitMessageState(updated, "queued");
  await addTaskEvent(updated.id, "approved", actorUserId, cleanNote);
  await recordAudit(db, {
    actorUserId,
    subjectUserId: updated.requesterUserId,
    action: "task.approve",
    resourceType: "task",
    resourceId: updated.id,
    decision: "allow",
  });
  await notifyTaskUpdate(updated, "task_approved", "任务请求已批准", `你已将任务「${description}」交给 ${updated.agent.displayName}，等待 Gateway 执行。`);
  await emitTaskUpdated(updated);
  await deliverTask(updated.id);
  return (await loadTask(updated.id)) ?? updated;
}

/** 历史任务（无审批步骤）的单级审批路径。 */
async function decideLegacyApproval(
  task: TaskWithRelations,
  approval: TaskWithRelations["approvals"][number],
  ownerUserId: string,
  decision: "approve" | "deny",
  note: string | null,
  now: Date,
): Promise<TaskWithRelations> {
  const description = task.goal.slice(0, 60);
  if (decision === "deny") {
    await db.$transaction([
      db.taskApproval.update({
        where: { id: approval.id },
        data: { decision: "denied", decisionNote: note, decidedAt: now },
      }),
      db.task.update({ where: { id: task.id }, data: { status: "rejected", finishedAt: now } }),
    ]);
    const rejected = (await loadTask(task.id))!;
    await emitMessageState(rejected, "rejected");
    await addTaskEvent(rejected.id, "rejected", ownerUserId, note);
    await appendTaskUpdateMessage(rejected, "任务请求已被拒绝。", "rejected");
    await recordAudit(db, {
      actorUserId: ownerUserId,
      subjectUserId: rejected.requesterUserId,
      action: "task.reject",
      resourceType: "task",
      resourceId: rejected.id,
      decision: "deny",
    });
    await notifyTaskUpdate(rejected, "task_rejected", "任务请求被拒绝", `${rejected.agent.displayName} 拒绝了任务「${description}」。`);
    await emitTaskUpdated(rejected);
    return rejected;
  }
  await db.$transaction([
    db.taskApproval.update({
      where: { id: approval.id },
      data: { decision: "approved", decisionNote: note, decidedAt: now },
    }),
    db.task.update({ where: { id: task.id }, data: { status: "queued" } }),
  ]);
  const queued = (await loadTask(task.id))!;
  await emitMessageState(queued, "queued");
  await addTaskEvent(queued.id, "approved", ownerUserId, note);
  await recordAudit(db, {
    actorUserId: ownerUserId,
    subjectUserId: queued.requesterUserId,
    action: "task.approve",
    resourceType: "task",
    resourceId: queued.id,
    decision: "allow",
  });
  await notifyTaskUpdate(queued, "task_approved", "任务请求已批准", `你已将任务「${description}」交给 ${queued.agent.displayName}，等待 Gateway 执行。`);
  await emitTaskUpdated(queued);
  await deliverTask(queued.id);
  return (await loadTask(queued.id)) ?? queued;
}

export async function cancelTask(taskId: string, actorUserId: string): Promise<TaskWithRelations> {
  const loaded = await loadTask(taskId);
  if (!loaded || (loaded.requesterUserId !== actorUserId && loaded.ownerUserId !== actorUserId)) {
    throw new AppError(404, ERROR_CODES.TASK_NOT_FOUND, "任务不存在");
  }
  const task = await expireTaskIfNeeded(loaded);
  if (isTerminalStatus(task.status)) {
    throw new AppError(409, ERROR_CODES.TASK_NOT_CANCELLABLE, "任务已结束，无法取消");
  }
  const agent = await db.agent.findUnique({ where: { id: task.agentId } });
  const socket = agent?.deviceId ? getDeviceSocket(agent.deviceId) : undefined;
  const wasDispatched = task.status === "queued" || task.status === "processing";
  const cancelled = await cancelTaskRecord(task, actorUserId, "user_cancelled", false);
  if (wasDispatched && socket) {
    socket.send(JSON.stringify({ kind: "cancel_task", taskId: cancelled.id }));
  }
  const otherUserId = actorUserId === cancelled.requesterUserId ? cancelled.ownerUserId : cancelled.requesterUserId;
  await createNotification({
    userId: otherUserId,
    type: "task_cancelled",
    title: "任务已被取消",
    body: `任务「${cancelled.goal.slice(0, 60)}」已被对方取消。`,
    resourceType: "task",
    resourceId: cancelled.id,
  });
  return cancelled;
}

/** 撤销分享、删除 Agent、删除好友或解绑设备时，取消尚未完成的任务。 */
export async function cancelActiveTasksByAgent(
  agentId: string,
  reason: string,
  options: { granteeUserId?: string; actorUserId?: string | null } = {},
): Promise<number> {
  const tasks = await db.task.findMany({
    where: {
      agentId,
      status: { in: ["awaiting_approval", "queued", "processing"] },
      ...(options.granteeUserId ? { requesterUserId: options.granteeUserId } : {}),
    },
    include: taskInclude,
  });
  const agent = await db.agent.findUnique({ where: { id: agentId }, select: { deviceId: true } });
  const socket = agent?.deviceId ? getDeviceSocket(agent.deviceId) : undefined;
  for (const task of tasks) {
    const wasDispatched = task.status === "queued" || task.status === "processing";
    await cancelTaskRecord(task, options.actorUserId ?? null, reason, false);
    if (wasDispatched && socket) socket.send(JSON.stringify({ kind: "cancel_task", taskId: task.id }));
  }
  return tasks.length;
}

export async function cancelActiveTasksByDevice(deviceId: string, reason: string, actorUserId: string | null): Promise<number> {
  const tasks = await db.task.findMany({
    where: {
      status: { in: ["awaiting_approval", "queued", "processing"] },
      agent: { deviceId },
    },
    include: taskInclude,
  });
  for (const task of tasks) {
    await cancelTaskRecord(task, actorUserId, reason, false);
  }
  return tasks.length;
}
