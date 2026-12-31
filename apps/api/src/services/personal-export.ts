import { ERROR_CODES } from "@mesh/contracts";
import { db } from "../db.js";
import { AppError } from "../errors.js";
import { parseStoredApprovalPolicy } from "./approval-policy.js";
import { publicSelf } from "../routes/auth.js";


function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export interface PersonalExportResult {
  payload: Record<string, unknown>;
  fileName: string;
}

/**
 * 个人数据导出（可携带权）数据构建：
 * - 仅导出与当前登录用户相关的数据，不包含其他用户的私有会话内容；
 * - 不包含密码哈希、会话令牌、设备凭证摘要、配对码、OAuth state/登录码摘要或任何存储内部路径。
 */
export async function buildPersonalExport(userId: string): Promise<PersonalExportResult> {
  const user = await db.user.findUnique({ where: { id: userId } });
  if (!user || user.deletedAt) {
    throw new AppError(404, ERROR_CODES.USER_NOT_FOUND, "用户不存在");
  }

  const [
    friendships,
    remarks,
    blocks,
    memberships,
    agentRows,
    deviceRows,
    taskRows,
    notificationRows,
    preference,
    identities,
    sessions,
    auditRows,
  ] = await Promise.all([
    db.friendship.findMany({
      where: { OR: [{ userAId: userId }, { userBId: userId }] },
      include: {
        userA: { select: { id: true, handle: true, nickname: true } },
        userB: { select: { id: true, handle: true, nickname: true } },
      },
      orderBy: { createdAt: "asc" },
    }),
    db.friendRemark.findMany({ where: { ownerUserId: userId } }),
    db.block.findMany({
      where: { blockerId: userId },
      include: { blocked: { select: { id: true, handle: true, nickname: true } } },
      orderBy: { createdAt: "asc" },
    }),
    db.conversationMember.findMany({
      where: { userId, conversation: { dissolvedAt: null } },
      include: {
        conversation: {
          include: {
            members: { include: { user: { select: { id: true, handle: true, nickname: true } } } },
            messages: {
              orderBy: { sequence: "asc" },
              include: { attachments: { orderBy: { createdAt: "asc" } } },
            },
          },
        },
      },
      orderBy: { conversation: { createdAt: "asc" } },
    }),
    db.agent.findMany({
      where: { userId },
      include: {
        device: {
          select: { id: true, name: true, platform: true, status: true, pairedAt: true, lastSeenAt: true },
        },
        permissions: {
          include: { grantee: { select: { id: true, handle: true, nickname: true } } },
          orderBy: { createdAt: "asc" },
        },
      },
      orderBy: { createdAt: "asc" },
    }),
    db.device.findMany({
      where: { userId },
      select: {
        id: true,
        name: true,
        platform: true,
        status: true,
        pairedAt: true,
        lastSeenAt: true,
        revokedAt: true,
      },
      orderBy: { pairedAt: "asc" },
    }),
    db.task.findMany({
      where: { OR: [{ requesterUserId: userId }, { ownerUserId: userId }] },
      include: {
        agent: { select: { displayName: true } },
        approvalSteps: {
          orderBy: { step: "asc" },
          select: {
            step: true,
            approverUserId: true,
            approverRole: true,
            requestedScope: true,
            decision: true,
            decisionNote: true,
            decidedAt: true,
            expiresAt: true,
          },
        },
        artifacts: { orderBy: { createdAt: "asc" } },
      },
      orderBy: { createdAt: "asc" },
    }),
    db.notification.findMany({
      where: { userId },
      orderBy: { createdAt: "asc" },
    }),
    db.notificationPreference.findUnique({ where: { userId } }),
    db.authIdentity.findMany({
      where: { userId },
      select: { provider: true, providerSubject: true, displayName: true, linkedAt: true },
      orderBy: { linkedAt: "asc" },
    }),
    db.session.findMany({
      where: { userId },
      select: { id: true, createdAt: true, expiresAt: true, revokedAt: true },
      orderBy: { createdAt: "asc" },
    }),
    db.auditEvent.findMany({
      where: { OR: [{ actorUserId: userId }, { subjectUserId: userId }] },
      orderBy: { createdAt: "desc" },
    }),
  ]);

  const remarkMap = new Map(remarks.map((item) => [item.friendUserId, item.remark]));
  const friends = friendships.map((friendship) => {
    const other = friendship.userAId === userId ? friendship.userB : friendship.userA;
    return {
      id: other.id,
      handle: other.handle,
      nickname: other.nickname,
      since: friendship.createdAt.toISOString(),
      remark: remarkMap.get(other.id) ?? null,
    };
  });
  const blockedUsers = blocks.map((block) => ({
    id: block.blocked.id,
    handle: block.blocked.handle,
    nickname: block.blocked.nickname,
    blockedAt: block.createdAt.toISOString(),
  }));
  const conversations = memberships.map((membership) => ({
    id: membership.conversationId,
    type: membership.conversation.type === "group" ? "group" : "direct",
    title: membership.conversation.type === "group" ? membership.conversation.title ?? null : null,
    ownerUserId: membership.conversation.type === "group" ? membership.conversation.ownerUserId ?? null : null,
    createdAt: membership.conversation.createdAt.toISOString(),
    lastMessageAt: membership.conversation.lastMessageAt?.toISOString() ?? null,
    members: membership.conversation.members.map((member) => ({
      id: member.user.id,
      handle: member.user.handle,
      nickname: member.user.nickname,
    })),
    messages: membership.conversation.messages.map((message) => ({
      id: message.id,
      sequence: message.sequence,
      senderUserId: message.senderUserId,
      recipientUserId: message.recipientUserId,
      targetAgentId: message.targetAgentId,
      type: message.type,
      body: message.body,
      deliveryState: message.deliveryState,
      recalledAt: message.recalledAt?.toISOString() ?? null,
      createdAt: message.createdAt.toISOString(),
      attachments: message.attachments.map((attachment) => ({
        id: attachment.id,
        fileName: attachment.fileName,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
        createdAt: attachment.createdAt.toISOString(),
      })),
    })),
  }));
  const agents = agentRows.map((agent) => ({
    id: agent.id,
    provider: agent.provider,
    displayName: agent.displayName,
    runtimeMode: agent.runtimeMode,
    capabilities: parseJson<string[]>(agent.capabilities, []),
    approvalPolicy: parseStoredApprovalPolicy(agent.approvalPolicy),
    visibility: agent.visibility,
    isDefaultReceiver: agent.isDefaultReceiver,
    status: agent.status,
    lastSeenAt: agent.lastSeenAt?.toISOString() ?? null,
    createdAt: agent.createdAt.toISOString(),
    device: agent.device
      ? {
          id: agent.device.id,
          name: agent.device.name,
          platform: agent.device.platform,
          status: agent.device.status,
          pairedAt: agent.device.pairedAt.toISOString(),
          lastSeenAt: agent.device.lastSeenAt?.toISOString() ?? null,
        }
      : null,
    shares: agent.permissions.map((permission) => ({
      grantee: permission.grantee,
      allowedTypes: parseJson<string[]>(permission.allowedTypes, []),
      grantedAt: permission.createdAt.toISOString(),
      revokedAt: permission.revokedAt?.toISOString() ?? null,
    })),
  }));
  const devices = deviceRows.map((device) => ({
    id: device.id,
    name: device.name,
    platform: device.platform,
    status: device.status,
    pairedAt: device.pairedAt.toISOString(),
    lastSeenAt: device.lastSeenAt?.toISOString() ?? null,
    revokedAt: device.revokedAt?.toISOString() ?? null,
  }));
  const tasks = taskRows.map((task) => ({
    id: task.id,
    conversationId: task.conversationId,
    messageId: task.messageId,
    requesterUserId: task.requesterUserId,
    ownerUserId: task.ownerUserId,
    agentId: task.agentId,
    agentName: task.agent.displayName,
    status: task.status,
    goal: task.goal,
    scope: parseJson<Record<string, unknown> | null>(task.scopeJson, null),
    resultBody: task.resultBody,
    errorCode: task.errorCode,
    attemptNumber: task.attemptNumber,
    retryOfTaskId: task.retryOfTaskId,
    createdAt: task.createdAt.toISOString(),
    updatedAt: task.updatedAt.toISOString(),
    approvals: task.approvalSteps.map((step) => ({
      step: step.step,
      approverUserId: step.approverUserId,
      approverRole: step.approverRole,
      requestedScope: parseJson<Record<string, unknown> | null>(step.requestedScope, null),
      decision: step.decision,
      decisionNote: step.decisionNote,
      decidedAt: step.decidedAt?.toISOString() ?? null,
      expiresAt: step.expiresAt.toISOString(),
    })),
    artifacts: task.artifacts.map((artifact) => ({
      id: artifact.id,
      fileName: artifact.fileName,
      mimeType: artifact.mimeType,
      sizeBytes: artifact.sizeBytes,
      createdAt: artifact.createdAt.toISOString(),
    })),
  }));
  const notifications = notificationRows.map((notification) => ({
    id: notification.id,
    type: notification.type,
    title: notification.title,
    body: notification.body,
    resourceType: notification.resourceType,
    resourceId: notification.resourceId,
    readAt: notification.readAt?.toISOString() ?? null,
    createdAt: notification.createdAt.toISOString(),
  }));
  const auditEvents = auditRows.map((event) => ({
    id: event.id,
    action: event.action,
    resourceType: event.resourceType,
    resourceId: event.resourceId,
    decision: event.decision,
    detail: event.detail,
    role:
      event.actorUserId === userId && event.subjectUserId === userId
        ? "actor_subject"
        : event.actorUserId === userId
          ? "actor"
          : "subject",
    createdAt: event.createdAt.toISOString(),
  }));

  const exportedAt = new Date().toISOString();
  const payload = {
    formatVersion: 1,
    exportedAt,
    account: publicSelf(user),
    friends,
    blockedUsers,
    conversations,
    agents,
    devices,
    tasks,
    notifications,
    notificationPreferences: preference
      ? {
          socialEnabled: preference.socialEnabled,
          tasksEnabled: preference.tasksEnabled,
          mutedTypes: parseJson<string[]>(preference.mutedTypes, []),
          updatedAt: preference.updatedAt.toISOString(),
        }
      : { socialEnabled: true, tasksEnabled: true, mutedTypes: [], updatedAt: null },
    identities: identities.map((identity) => ({
      provider: identity.provider,
      providerSubject: identity.providerSubject,
      displayName: identity.displayName,
      linkedAt: identity.linkedAt.toISOString(),
    })),
    sessions: sessions.map((session) => ({
      id: session.id,
      createdAt: session.createdAt.toISOString(),
      expiresAt: session.expiresAt.toISOString(),
      revokedAt: session.revokedAt?.toISOString() ?? null,
    })),
    auditEvents,
  };
  return { payload, fileName: `mesh-export-${user.handle}-${exportedAt.slice(0, 10)}.json` };
}
