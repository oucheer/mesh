import { Prisma } from "@prisma/client";
import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import {
  ERROR_CODES,
  type ConversationMemberDTO,
  type ConversationSummary,
  type GroupInviteDTO,
  type GroupJoinRequestDTO,
  type GroupJoinResultDTO,
  type MessageDTO,
} from "@mesh/contracts";
import { db } from "../db.js";
import { AppError } from "../errors.js";
import { requireAuth } from "../auth/session.js";
import { recordAudit } from "../services/audit.js";
import { consume } from "../services/rate-limit.js";
import { emitToUser } from "../services/realtime.js";
import { deliverMessageToAgent } from "../services/agent-messages.js";
import { createNotification } from "../services/notifications.js";
import { areFriends, hasBlockBetween, ensureDirectConversation, toProfileForViewer } from "./friends.js";
import { MAX_ATTACHMENTS_PER_MESSAGE, toAttachmentDTO } from "../services/attachments.js";

const MAX_MESSAGE_LENGTH = 8000;
const MESSAGE_PREVIEW_LENGTH = 120;
/** 群聊成员上限（含群主）；默认规则见 ADR-016。 */
const MAX_GROUP_MEMBERS = 50;
const MAX_GROUP_TITLE_LENGTH = 50;
const MAX_GROUP_ANNOUNCEMENT_LENGTH = 500;
/** 邀请链接默认有效期（天）；ADR-018 默认规则。 */
const GROUP_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_GROUP_MENTIONS = 10;

type MembershipWithConversation = Prisma.ConversationMemberGetPayload<{
  include: { conversation: true };
}>;

type ConversationWithMembers = Prisma.ConversationGetPayload<{
  include: { members: { include: { user: true } } };
}>;

type MemberWithUser = ConversationWithMembers["members"][number];

type LatestMessagePreview = {
  type: string;
  body: string;
  senderUserId: string;
  createdAt: Date;
  attachments?: { fileName: string }[];
};

type MessageRow = {
  id: string;
  conversationId: string;
  sequence: number;
  senderUserId: string;
  sender?: { handle: string; nickname: string } | null;
  recipientUserId: string | null;
  targetAgentId: string | null;
  targetAgent: { displayName: string } | null;
  type: string;
  body: string;
  deliveryState: string;
  correlationId: string | null;
  recalledAt?: Date | null;
  mentions?: string | null;
  attachments?: { id: string; fileName: string; mimeType: string; sizeBytes: number; createdAt: Date }[];
  createdAt: Date;
};

function parseMentions(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

function toMessageDTO(message: MessageRow): MessageDTO {
  const attachments = (message.attachments ?? []).map(toAttachmentDTO);
  return {
    id: message.id,
    conversationId: message.conversationId,
    sequence: message.sequence,
    senderUserId: message.senderUserId,
    senderHandle: message.sender?.handle ?? null,
    senderNickname: message.sender?.nickname ?? null,
    recipientUserId: message.recipientUserId,
    targetAgentId: message.targetAgentId,
    targetAgentName: message.targetAgent?.displayName ?? null,
    type: message.type as MessageDTO["type"],
    body: message.body,
    deliveryState: message.deliveryState as MessageDTO["deliveryState"],
    correlationId: message.correlationId,
    recalledAt: message.recalledAt?.toISOString() ?? null,
    mentions: parseMentions(message.mentions),
    attachment: attachments[0] ?? null,
    attachments,
    createdAt: message.createdAt.toISOString(),
  };
}

async function getMembership(
  conversationId: string,
  userId: string,
): Promise<MembershipWithConversation> {
  const membership = await db.conversationMember.findUnique({
    where: { conversationId_userId: { conversationId, userId } },
    include: { conversation: true },
  });
  if (!membership || membership.conversation.dissolvedAt) {
    throw new AppError(404, ERROR_CODES.CONVERSATION_NOT_FOUND, "会话不存在");
  }
  return membership;
}

async function getMemberIds(conversationId: string): Promise<string[]> {
  const members = await db.conversationMember.findMany({
    where: { conversationId },
    orderBy: { joinedAt: "asc" },
    select: { userId: true },
  });
  return members.map((member) => member.userId);
}

/** 仅用于 direct 会话：返回对端用户 id。 */
async function getMessagePeerId(conversationId: string, userId: string): Promise<string> {
  const members = await db.conversationMember.findMany({
    where: { conversationId },
    select: { userId: true },
  });
  const peer = members.find((member) => member.userId !== userId);
  if (!peer) {
    throw new AppError(404, ERROR_CODES.CONVERSATION_NOT_FOUND, "会话不存在");
  }
  return peer.userId;
}

async function findExistingMessage(
  conversationId: string,
  senderUserId: string,
  clientMessageId: string,
): Promise<MessageRow | null> {
  return db.message.findUnique({
    where: {
      conversationId_senderUserId_clientMessageId: {
        conversationId,
        senderUserId,
        clientMessageId,
      },
    },
    include: {
      sender: { select: { handle: true, nickname: true } },
      targetAgent: { select: { displayName: true } },
      attachments: { orderBy: { createdAt: "asc" } },
    },
  });
}

/** direct 会话：目标 Agent 必须属于对端，且对端已把该 Agent 分享给发送者。 */
async function validateTargetAgent(
  agentId: string,
  senderId: string,
  peerId: string,
): Promise<void> {
  const agent = await db.agent.findUnique({ where: { id: agentId } });
  if (!agent || agent.userId !== peerId || agent.status === "deleted") {
    throw new AppError(404, ERROR_CODES.AGENT_NOT_FOUND, "目标 Agent 不存在");
  }
  const permission = await db.agentPermission.findFirst({
    where: {
      agentId,
      granteeUserId: senderId,
      revokedAt: null,
    },
  });
  if (!permission) {
    throw new AppError(403, ERROR_CODES.AGENT_NOT_SHARED, "该 Agent 未分享给你");
  }
  const allowedTypes = JSON.parse(permission.allowedTypes) as string[];
  if (!allowedTypes.includes("text")) {
    throw new AppError(403, ERROR_CODES.MESSAGE_TYPE_NOT_ALLOWED, "该 Agent 不接受普通文本消息");
  }
}

/**
 * 群聊：目标 Agent 必须属于当前群成员。
 * 群成员可以向自己的 Agent 发消息（无需分享）；向其他成员的 Agent 发消息仍要求对方把 Agent 分享给自己并授予 text 能力。
 */
async function validateGroupTargetAgent(
  agentId: string,
  senderId: string,
  memberIds: string[],
): Promise<void> {
  const agent = await db.agent.findUnique({ where: { id: agentId } });
  if (!agent || agent.status === "deleted" || !memberIds.includes(agent.userId)) {
    throw new AppError(404, ERROR_CODES.AGENT_NOT_FOUND, "目标 Agent 不存在或不在本群聊中");
  }
  if (agent.userId === senderId) return;
  const permission = await db.agentPermission.findFirst({
    where: {
      agentId,
      granteeUserId: senderId,
      revokedAt: null,
    },
  });
  if (!permission) {
    throw new AppError(403, ERROR_CODES.AGENT_NOT_SHARED, "该 Agent 未分享给你");
  }
  const allowedTypes = JSON.parse(permission.allowedTypes) as string[];
  if (!allowedTypes.includes("text")) {
    throw new AppError(403, ERROR_CODES.MESSAGE_TYPE_NOT_ALLOWED, "该 Agent 不接受普通文本消息");
  }
}

function messagePreview(latest: LatestMessagePreview | null): string | null {
  if (!latest) return null;
  if (latest.type === "attachment" && !latest.body) {
    return `[附件] ${latest.attachments?.[0]?.fileName ?? ""}`.trim();
  }
  return latest.body.slice(0, MESSAGE_PREVIEW_LENGTH);
}

async function toMemberDTOs(members: MemberWithUser[], viewerId: string): Promise<ConversationMemberDTO[]> {
  const result: ConversationMemberDTO[] = [];
  for (const member of members) {
    result.push({
      user: await toProfileForViewer(member.user, viewerId),
      role: member.role === "owner" ? "owner" : "member",
      joinedAt: member.joinedAt.toISOString(),
    });
  }
  return result;
}

async function serializeConversation(
  conversation: ConversationWithMembers,
  viewerId: string,
  options: { remark?: string | null; unreadCount: number; latest: LatestMessagePreview | null },
): Promise<ConversationSummary> {
  const isGroup = conversation.type === "group";
  const members = await toMemberDTOs(conversation.members, viewerId);
  let peer: ConversationMemberDTO["user"] | null = null;
  if (!isGroup) {
    const peerIndex = conversation.members.findIndex((member) => member.userId !== viewerId);
    if (peerIndex < 0 || !members[peerIndex]) {
      throw new AppError(500, ERROR_CODES.INTERNAL_ERROR, "会话成员数据异常");
    }
    peer = members[peerIndex].user;
  }
  const ownerMember = isGroup
    ? conversation.members.find((member) => member.role === "owner") ?? null
    : null;
  return {
    id: conversation.id,
    type: isGroup ? "group" : "direct",
    title: isGroup ? conversation.title?.trim() || "群聊" : null,
    peer,
    peerRemark: isGroup ? null : options.remark ?? null,
    peerPresence: isGroup ? "unknown" : (peer as { online?: boolean } | null)?.online === true ? "online" : "offline",
    lastMessageAt: options.latest?.createdAt.toISOString() ?? null,
    lastMessagePreview: messagePreview(options.latest),
    lastMessageSenderId: options.latest?.senderUserId ?? null,
    unreadCount: options.unreadCount,
    memberCount: conversation.members.length,
    ownerUserId: isGroup ? conversation.ownerUserId ?? ownerMember?.userId ?? null : null,
    members,
    dissolvedAt: conversation.dissolvedAt?.toISOString() ?? null,
    announcement: isGroup ? conversation.announcement ?? null : null,
    announcementUpdatedAt: isGroup ? conversation.announcementUpdatedAt?.toISOString() ?? null : null,
  };
}

async function serializeConversationById(
  conversationId: string,
  viewerId: string,
): Promise<ConversationSummary> {
  const conversation = await db.conversation.findUnique({
    where: { id: conversationId },
    include: {
      members: { include: { user: true }, orderBy: { joinedAt: "asc" } },
    },
  });
  if (!conversation) {
    throw new AppError(404, ERROR_CODES.CONVERSATION_NOT_FOUND, "会话不存在");
  }
  const viewerMember = conversation.members.find((member) => member.userId === viewerId);
  if (!viewerMember) {
    throw new AppError(404, ERROR_CODES.CONVERSATION_NOT_FOUND, "会话不存在");
  }
  const peerMember = conversation.members.find((member) => member.userId !== viewerId);
  const [latest, unreadCount, remark] = await Promise.all([
    db.message.findFirst({
      where: { conversationId },
      orderBy: { sequence: "desc" },
      include: { attachments: { orderBy: { createdAt: "asc" }, take: 1 } },
    }),
    db.message.count({
      where: {
        conversationId,
        sequence: { gt: viewerMember.lastReadSequence },
        senderUserId: { not: viewerId },
      },
    }),
    conversation.type === "direct" && peerMember
      ? db.friendRemark.findUnique({
          where: {
            ownerUserId_friendUserId: { ownerUserId: viewerId, friendUserId: peerMember.userId },
          },
          select: { remark: true },
        })
      : Promise.resolve(null),
  ]);
  return serializeConversation(conversation, viewerId, {
    remark: remark?.remark ?? null,
    unreadCount,
    latest: latest ?? null,
  });
}

function parseMemberIds(raw: unknown, fieldName = "memberIds"): string[] {
  if (!Array.isArray(raw)) {
    throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, `${fieldName} 必须是用户 ID 数组`);
  }
  const ids: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !item.trim() || item.trim().length > 128) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "成员标识无效");
    }
    const id = item.trim();
    if (ids.includes(id)) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "成员不能重复");
    }
    ids.push(id);
  }
  return ids;
}

function normalizeGroupTitle(raw: unknown, required: boolean): string | null {
  if (raw === undefined || raw === null) {
    if (required) throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "群聊标题不能为空");
    return null;
  }
  if (typeof raw !== "string") {
    throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "群聊标题格式无效");
  }
  const title = raw.trim();
  if (!title) {
    if (required) throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "群聊标题不能为空");
    return null;
  }
  if (title.length > MAX_GROUP_TITLE_LENGTH) {
    throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, `群聊标题不能超过 ${MAX_GROUP_TITLE_LENGTH} 个字符`);
  }
  return title;
}

function defaultGroupTitle(nicknames: string[]): string {
  const names = nicknames.slice(0, 3);
  const suffix = nicknames.length > 3 ? ` 等${nicknames.length}人` : "";
  return `${names.join("、")}${suffix}`.slice(0, MAX_GROUP_TITLE_LENGTH);
}

async function loadActiveUsers(userIds: string[]) {
  const users = await db.user.findMany({ where: { id: { in: userIds } } });
  const map = new Map(users.map((user) => [user.id, user]));
  return userIds.map((id) => {
    const user = map.get(id);
    if (!user || user.deletedAt || user.status !== "active") {
      throw new AppError(404, ERROR_CODES.USER_NOT_FOUND, "成员不存在或不可用");
    }
    return user;
  });
}

function requireGroupConversation(conversationType: string, action: string): void {
  if (conversationType !== "group") {
    throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, `${action}仅支持群聊`);
  }
}

function requireGroupOwner(membership: MembershipWithConversation, message: string): void {
  requireGroupConversation(membership.conversation.type, "该操作");
  if (membership.role !== "owner") {
    throw new AppError(403, ERROR_CODES.PERMISSION_DENIED, message);
  }
}

async function emitConversationUpdated(conversationId: string, userIds: string[]): Promise<void> {
  for (const userId of new Set(userIds)) {
    emitToUser(userId, { kind: "conversation.updated", conversationId });
  }
}

function serializeInvite(invite: Prisma.ConversationInviteGetPayload<Record<string, never>>): GroupInviteDTO {
  return {
    id: invite.id,
    token: invite.token,
    expiresAt: invite.expiresAt.toISOString(),
    createdAt: invite.createdAt.toISOString(),
    revokedAt: invite.revokedAt?.toISOString() ?? null,
  };
}

export function registerConversationRoutes(app: FastifyInstance): void {
  app.get("/v1/conversations", async (request) => {
    const viewer = requireAuth(request);
    const memberships = await db.conversationMember.findMany({
      where: { userId: viewer.id, conversation: { dissolvedAt: null } },
      include: {
        conversation: {
          include: { members: { include: { user: true }, orderBy: { joinedAt: "asc" } } },
        },
      },
      orderBy: { conversation: { lastMessageAt: "desc" } },
    });
    const remarks = await db.friendRemark.findMany({
      where: { ownerUserId: viewer.id },
      select: { friendUserId: true, remark: true },
    });
    const remarkMap = new Map(remarks.map((item) => [item.friendUserId, item.remark]));
    const [latestRows, unreadRows] = await Promise.all([
      db.conversation.findMany({
        where: { id: { in: memberships.map((m) => m.conversationId) } },
        select: {
          id: true,
          messages: {
            orderBy: { sequence: "desc" },
            take: 1,
            select: {
              type: true,
              body: true,
              senderUserId: true,
              createdAt: true,
              attachments: {
                select: { fileName: true },
                orderBy: { createdAt: "asc" },
                take: 1,
              },
            },
          },
        },
      }),
      Promise.all(
        memberships.map((membership) =>
          db.message.count({
            where: {
              conversationId: membership.conversationId,
              sequence: { gt: membership.lastReadSequence },
              senderUserId: { not: viewer.id },
            },
          }),
        ),
      ),
    ]);
    const latestMap = new Map(
      latestRows.map((row) => [row.id, row.messages[0] ?? null]),
    );
    return Promise.all(
      memberships.map(async (membership, index) => {
        const conversation = membership.conversation;
        const peer =
          conversation.type === "direct"
            ? conversation.members.find((member) => member.userId !== viewer.id)
            : undefined;
        return serializeConversation(conversation, viewer.id, {
          remark: peer ? remarkMap.get(peer.userId) ?? null : null,
          unreadCount: unreadRows[index] ?? 0,
          latest: latestMap.get(membership.conversationId) ?? null,
        });
      }),
    );
  });

  app.post("/v1/conversations/direct", async (request, reply) => {
    const viewer = requireAuth(request);
    const body = request.body as { userId?: string; handle?: string };
    let peer = null;
    if (body.userId) {
      peer = await db.user.findUnique({ where: { id: body.userId } });
    } else if (body.handle?.trim()) {
      peer = await db.user.findUnique({
        where: { handle: body.handle.trim().toLowerCase() },
      });
    }
    if (!peer || peer.deletedAt || peer.status !== "active") {
      throw new AppError(404, ERROR_CODES.USER_NOT_FOUND, "未找到该用户");
    }
    if (peer.id === viewer.id) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "不能与自己创建会话");
    }
    if (await hasBlockBetween(viewer.id, peer.id)) {
      throw new AppError(403, ERROR_CODES.USER_BLOCKED, "无法与该用户建立会话");
    }
    if (!(await areFriends(viewer.id, peer.id))) {
      throw new AppError(403, ERROR_CODES.FRIEND_REQUIRED, "仅好友可以建立会话");
    }
    const conversationId = await ensureDirectConversation(viewer.id, peer.id);
    reply.code(201);
    return { conversationId, peer: await toProfileForViewer(peer, viewer.id) };
  });

  // 创建群聊：只能邀请好友；邀请人与被邀请人之间不能存在拉黑关系。
  app.post("/v1/conversations/groups", async (request, reply) => {
    const viewer = requireAuth(request);
    const body = request.body as { title?: unknown; memberIds?: unknown };
    const memberIds = parseMemberIds(body.memberIds);
    if (memberIds.includes(viewer.id)) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "成员列表中不能包含自己");
    }
    if (memberIds.length === 0) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "创建群聊至少需要邀请 1 位好友");
    }
    if (memberIds.length > MAX_GROUP_MEMBERS - 1) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, `群聊成员最多 ${MAX_GROUP_MEMBERS} 人`);
    }
    const providedTitle = normalizeGroupTitle(body.title, false);
    if (!consume(`group-create:${viewer.id}`, 20, 60 * 1000)) {
      throw new AppError(429, ERROR_CODES.RATE_LIMITED, "创建群聊过于频繁，请稍后再试");
    }
    const invited = await loadActiveUsers(memberIds);
    for (const user of invited) {
      if (await hasBlockBetween(viewer.id, user.id)) {
        throw new AppError(403, ERROR_CODES.USER_BLOCKED, "存在拉黑关系的用户无法加入群聊");
      }
      if (!(await areFriends(viewer.id, user.id))) {
        throw new AppError(403, ERROR_CODES.FRIEND_REQUIRED, "只能邀请好友加入群聊");
      }
    }
    const title = providedTitle ?? defaultGroupTitle(invited.map((user) => user.nickname));
    const now = new Date();
    const conversationId = await db.$transaction(async (tx) => {
      const conversation = await tx.conversation.create({
        data: { type: "group", title, ownerUserId: viewer.id },
      });
      await tx.conversationMember.createMany({
        data: [
          { conversationId: conversation.id, userId: viewer.id, role: "owner", joinedAt: now },
          ...invited.map((user) => ({
            conversationId: conversation.id,
            userId: user.id,
            role: "member",
            joinedAt: now,
          })),
        ],
      });
      return conversation.id;
    });
    const actor = await db.user.findUnique({
      where: { id: viewer.id },
      select: { nickname: true },
    });
    for (const user of invited) {
      await createNotification({
        userId: user.id,
        type: "group_invited",
        title: `你被加入群聊「${title}」`,
        body: `由 ${actor?.nickname ?? "群主"} 创建`,
        resourceType: "conversation",
        resourceId: conversationId,
      }).catch(() => undefined);
    }
    await recordAudit(db, {
      actorUserId: viewer.id,
      action: "group.create",
      resourceType: "conversation",
      resourceId: conversationId,
      detail: `members=${invited.length}`,
    });
    await emitConversationUpdated(conversationId, [viewer.id, ...memberIds]);
    reply.code(201);
    return { conversation: await serializeConversationById(conversationId, viewer.id) };
  });

  // 重命名群聊 / 更新群公告（仅群主）。
  app.patch("/v1/conversations/:conversationId", async (request) => {
    const viewer = requireAuth(request);
    const params = request.params as { conversationId?: string };
    const conversationId = params.conversationId ?? "";
    const membership = await getMembership(conversationId, viewer.id);
    requireGroupOwner(membership, "仅群主可以修改群聊信息");
    const body = request.body as { title?: unknown; announcement?: unknown };
    const updates: { title?: string; announcement?: string | null; announcementUpdatedAt?: Date } = {};
    let touchedAnnouncement = false;
    if (body.title !== undefined) {
      const title = normalizeGroupTitle(body.title, true);
      if (!title) {
        throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "群聊标题不能为空");
      }
      updates.title = title;
    }
    if (body.announcement !== undefined) {
      if (body.announcement !== null && typeof body.announcement !== "string") {
        throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "群公告格式无效");
      }
      const announcement =
        typeof body.announcement === "string" ? body.announcement.trim() : "";
      if (announcement.length > MAX_GROUP_ANNOUNCEMENT_LENGTH) {
        throw new AppError(
          400,
          ERROR_CODES.VALIDATION_ERROR,
          `群公告不能超过 ${MAX_GROUP_ANNOUNCEMENT_LENGTH} 个字符`,
        );
      }
      updates.announcement = announcement || null;
      updates.announcementUpdatedAt = new Date();
      touchedAnnouncement = true;
    }
    if (updates.title === undefined && !touchedAnnouncement) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "没有需要更新的内容");
    }
    await db.conversation.update({ where: { id: conversationId }, data: updates });
    await recordAudit(db, {
      actorUserId: viewer.id,
      action: touchedAnnouncement && updates.title === undefined ? "group.announcement" : "group.update",
      resourceType: "conversation",
      resourceId: conversationId,
      detail: touchedAnnouncement && updates.title === undefined
        ? `announcement:${updates.announcement ? "set" : "cleared"}`
        : undefined,
    });
    const memberIds = await getMemberIds(conversationId);
    await emitConversationUpdated(conversationId, memberIds);
    return { conversation: await serializeConversationById(conversationId, viewer.id) };
  });

  // 生成群邀请链接（仅群主；默认 7 天有效，可重复使用）。
  app.post("/v1/conversations/:conversationId/invites", async (request, reply) => {
    const viewer = requireAuth(request);
    const params = request.params as { conversationId?: string };
    const conversationId = params.conversationId ?? "";
    const membership = await getMembership(conversationId, viewer.id);
    requireGroupOwner(membership, "仅群主可以生成邀请链接");
    if (!consume(`group-invite:${viewer.id}`, 20, 60 * 1000)) {
      throw new AppError(429, ERROR_CODES.RATE_LIMITED, "生成邀请链接过于频繁，请稍后再试");
    }
    const invite = await db.conversationInvite.create({
      data: {
        conversationId,
        token: randomBytes(24).toString("hex"),
        createdById: viewer.id,
        expiresAt: new Date(Date.now() + GROUP_INVITE_TTL_MS),
      },
    });
    await recordAudit(db, {
      actorUserId: viewer.id,
      action: "group.invite.create",
      resourceType: "conversation",
      resourceId: conversationId,
    });
    reply.code(201);
    return { invite: serializeInvite(invite) };
  });

  // 查看群邀请链接列表（仅群主）。
  app.get("/v1/conversations/:conversationId/invites", async (request) => {
    const viewer = requireAuth(request);
    const params = request.params as { conversationId?: string };
    const conversationId = params.conversationId ?? "";
    const membership = await getMembership(conversationId, viewer.id);
    requireGroupOwner(membership, "仅群主可以查看邀请链接");
    const invites = await db.conversationInvite.findMany({
      where: { conversationId },
      orderBy: { createdAt: "desc" },
    });
    return { invites: invites.map(serializeInvite) };
  });

  // 撤销群邀请链接（仅群主）。
  app.delete("/v1/conversations/:conversationId/invites/:inviteId", async (request) => {
    const viewer = requireAuth(request);
    const params = request.params as { conversationId?: string; inviteId?: string };
    const conversationId = params.conversationId ?? "";
    const membership = await getMembership(conversationId, viewer.id);
    requireGroupOwner(membership, "仅群主可以撤销邀请链接");
    const invite = await db.conversationInvite.findUnique({
      where: { id: params.inviteId ?? "" },
    });
    if (!invite || invite.conversationId !== conversationId || invite.revokedAt) {
      throw new AppError(404, ERROR_CODES.INVITE_INVALID, "邀请链接不存在或已撤销");
    }
    const updated = await db.conversationInvite.update({
      where: { id: invite.id },
      data: { revokedAt: new Date() },
    });
    await recordAudit(db, {
      actorUserId: viewer.id,
      action: "group.invite.revoke",
      resourceType: "conversation",
      resourceId: conversationId,
    });
    return { invite: serializeInvite(updated) };
  });

  // 凭邀请链接申请加入群聊（需要登录；默认需群主审批）。
  app.post("/v1/group-join", async (request, reply) => {
    const viewer = requireAuth(request);
    const body = request.body as { token?: unknown };
    const token = typeof body.token === "string" ? body.token.trim() : "";
    if (!token || token.length > 128) {
      throw new AppError(400, ERROR_CODES.INVITE_INVALID, "邀请链接无效");
    }
    if (!consume(`group-join:${viewer.id}`, 10, 60 * 1000)) {
      throw new AppError(429, ERROR_CODES.RATE_LIMITED, "申请加入过于频繁，请稍后再试");
    }
    const invite = await db.conversationInvite.findUnique({
      where: { token },
      include: { conversation: { include: { members: { select: { userId: true } } } } },
    });
    if (
      !invite ||
      invite.revokedAt ||
      invite.expiresAt.getTime() <= Date.now() ||
      invite.conversation.type !== "group" ||
      invite.conversation.dissolvedAt
    ) {
      throw new AppError(404, ERROR_CODES.INVITE_INVALID, "邀请链接无效或已过期");
    }
    const conversation = invite.conversation;
    if (conversation.members.some((member) => member.userId === viewer.id)) {
      throw new AppError(409, ERROR_CODES.ALREADY_MEMBER, "你已在群聊中");
    }
    for (const member of conversation.members) {
      if (await hasBlockBetween(viewer.id, member.userId)) {
        throw new AppError(403, ERROR_CODES.USER_BLOCKED, "与群成员存在拉黑关系，无法加入");
      }
    }
    const existing = await db.conversationJoinRequest.findUnique({
      where: { conversationId_userId: { conversationId: conversation.id, userId: viewer.id } },
    });
    if (existing && existing.status === "pending") {
      reply.code(202);
      return {
        outcome: "requested",
        conversationId: conversation.id,
        conversationTitle: conversation.title,
      } satisfies GroupJoinResultDTO;
    }
    if (existing) {
      await db.conversationJoinRequest.update({
        where: { id: existing.id },
        data: { status: "pending", handledById: null, handledAt: null },
      });
    } else {
      await db.conversationJoinRequest.create({
        data: { conversationId: conversation.id, userId: viewer.id },
      });
    }
    const applicant = await db.user.findUnique({
      where: { id: viewer.id },
      select: { nickname: true, handle: true },
    });
    const ownerId = conversation.ownerUserId
      ?? conversation.members.find((member) => member.userId === invite.createdById)?.userId
      ?? null;
    if (ownerId) {
      await createNotification({
        userId: ownerId,
        type: "group_join_requested",
        title: `${applicant?.nickname ?? "用户"} 申请加入「${conversation.title ?? "群聊"}」`,
        body: "请到群聊成员管理中审批",
        resourceType: "conversation",
        resourceId: conversation.id,
      }).catch(() => undefined);
    }
    await recordAudit(db, {
      actorUserId: viewer.id,
      action: "group.join.request",
      resourceType: "conversation",
      resourceId: conversation.id,
    });
    reply.code(202);
    return {
      outcome: "requested",
      conversationId: conversation.id,
      conversationTitle: conversation.title,
    } satisfies GroupJoinResultDTO;
  });

  // 查看待审批入群申请（仅群主）。
  app.get("/v1/conversations/:conversationId/join-requests", async (request) => {
    const viewer = requireAuth(request);
    const params = request.params as { conversationId?: string };
    const conversationId = params.conversationId ?? "";
    const membership = await getMembership(conversationId, viewer.id);
    requireGroupOwner(membership, "仅群主可以查看入群申请");
    const requests = await db.conversationJoinRequest.findMany({
      where: { conversationId, status: "pending" },
      include: { user: true },
      orderBy: { createdAt: "desc" },
    });
    const serialized: GroupJoinRequestDTO[] = [];
    for (const item of requests) {
      serialized.push({
        id: item.id,
        conversationId: item.conversationId,
        user: await toProfileForViewer(item.user, viewer.id),
        status: "pending",
        createdAt: item.createdAt.toISOString(),
      });
    }
    return { requests: serialized };
  });

  // 审批入群申请（仅群主）：批准后成员立即入群。
  app.post("/v1/conversations/:conversationId/join-requests/:requestId/:decision", async (request) => {
    const viewer = requireAuth(request);
    const params = request.params as { conversationId?: string; requestId?: string; decision?: string };
    const conversationId = params.conversationId ?? "";
    const decision = params.decision === "approve" ? "approved" : params.decision === "reject" ? "rejected" : null;
    if (!decision) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "审批操作仅支持 approve / reject");
    }
    const membership = await getMembership(conversationId, viewer.id);
    requireGroupOwner(membership, "仅群主可以审批入群申请");
    const joinRequest = await db.conversationJoinRequest.findUnique({
      where: { id: params.requestId ?? "" },
      include: { user: true, conversation: { include: { members: { select: { userId: true } } } } },
    });
    if (!joinRequest || joinRequest.conversationId !== conversationId) {
      throw new AppError(404, ERROR_CODES.JOIN_REQUEST_NOT_FOUND, "入群申请不存在");
    }
    if (joinRequest.status !== "pending") {
      throw new AppError(409, ERROR_CODES.VALIDATION_ERROR, "该申请已被处理");
    }
    if (joinRequest.conversation.dissolvedAt) {
      throw new AppError(404, ERROR_CODES.CONVERSATION_NOT_FOUND, "会话不存在");
    }
    if (decision === "approved") {
      const memberIds = joinRequest.conversation.members.map((member) => member.userId);
      if (memberIds.length >= MAX_GROUP_MEMBERS) {
        throw new AppError(400, ERROR_CODES.GROUP_FULL, `群聊成员最多 ${MAX_GROUP_MEMBERS} 人`);
      }
      for (const memberId of memberIds) {
        if (await hasBlockBetween(viewer.id, memberId) || await hasBlockBetween(joinRequest.userId, memberId)) {
          throw new AppError(403, ERROR_CODES.USER_BLOCKED, "与群成员存在拉黑关系，无法加入");
        }
      }
      if (memberIds.includes(joinRequest.userId)) {
        await db.conversationJoinRequest.update({
          where: { id: joinRequest.id },
          data: { status: "approved", handledById: viewer.id, handledAt: new Date() },
        });
      } else {
        await db.$transaction(async (tx) => {
          await tx.conversationMember.create({
            data: { conversationId, userId: joinRequest.userId, role: "member", joinedAt: new Date() },
          });
          await tx.conversationJoinRequest.update({
            where: { id: joinRequest.id },
            data: { status: "approved", handledById: viewer.id, handledAt: new Date() },
          });
        });
        await createNotification({
          userId: joinRequest.userId,
          type: "group_join_handled",
          title: `你已加入群聊「${joinRequest.conversation.title ?? "群聊"}」`,
          body: `群主已通过你的申请`,
          resourceType: "conversation",
          resourceId: conversationId,
        }).catch(() => undefined);
        await recordAudit(db, {
          actorUserId: viewer.id,
          action: "group.join.approve",
          resourceType: "conversation",
          resourceId: conversationId,
          subjectUserId: joinRequest.userId,
        });
        const allMemberIds = await getMemberIds(conversationId);
        await emitConversationUpdated(conversationId, allMemberIds);
      }
    } else {
      await db.conversationJoinRequest.update({
        where: { id: joinRequest.id },
        data: { status: "rejected", handledById: viewer.id, handledAt: new Date() },
      });
      await createNotification({
        userId: joinRequest.userId,
        type: "group_join_handled",
        title: `加入「${joinRequest.conversation.title ?? "群聊"}」的申请未通过`,
        body: "群主拒绝了你的申请",
        resourceType: "conversation",
        resourceId: conversationId,
      }).catch(() => undefined);
      await recordAudit(db, {
        actorUserId: viewer.id,
        action: "group.join.reject",
        resourceType: "conversation",
        resourceId: conversationId,
        subjectUserId: joinRequest.userId,
      });
    }
    return { ok: true, status: decision };
  });

  // 添加群成员（仅群主；新成员必须是群主好友，且与所有现有成员无拉黑关系）。
  app.post("/v1/conversations/:conversationId/members", async (request) => {
    const viewer = requireAuth(request);
    const params = request.params as { conversationId?: string };
    const conversationId = params.conversationId ?? "";
    const membership = await getMembership(conversationId, viewer.id);
    requireGroupOwner(membership, "仅群主可以添加群成员");
    const body = request.body as { userIds?: unknown };
    const requestedIds = parseMemberIds(body.userIds, "userIds");
    if (requestedIds.length === 0) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "至少需要选择 1 位好友");
    }
    if (requestedIds.includes(viewer.id)) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "成员列表中不能包含自己");
    }
    const existingMembers = await db.conversationMember.findMany({
      where: { conversationId },
      select: { userId: true },
    });
    const existingIds = new Set(existingMembers.map((member) => member.userId));
    const newIds = requestedIds.filter((id) => !existingIds.has(id));
    if (newIds.length === 0) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "所选用户已在群聊中");
    }
    if (existingIds.size + newIds.length > MAX_GROUP_MEMBERS) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, `群聊成员最多 ${MAX_GROUP_MEMBERS} 人`);
    }
    const invited = await loadActiveUsers(newIds);
    for (const user of invited) {
      if (await hasBlockBetween(viewer.id, user.id)) {
        throw new AppError(403, ERROR_CODES.USER_BLOCKED, "存在拉黑关系的用户无法加入群聊");
      }
      if (!(await areFriends(viewer.id, user.id))) {
        throw new AppError(403, ERROR_CODES.FRIEND_REQUIRED, "只能邀请好友加入群聊");
      }
      for (const existingId of existingIds) {
        if (await hasBlockBetween(existingId, user.id)) {
          throw new AppError(403, ERROR_CODES.USER_BLOCKED, "该用户与现有群成员存在拉黑关系，无法加入群聊");
        }
      }
    }
    const now = new Date();
    await db.conversationMember.createMany({
      data: invited.map((user) => ({
        conversationId,
        userId: user.id,
        role: "member",
        joinedAt: now,
      })),
    });
    const title = membership.conversation.title?.trim() || "群聊";
    const actor = await db.user.findUnique({
      where: { id: viewer.id },
      select: { nickname: true },
    });
    for (const user of invited) {
      await createNotification({
        userId: user.id,
        type: "group_invited",
        title: `你被加入群聊「${title}」`,
        body: `由 ${actor?.nickname ?? "群主"} 邀请`,
        resourceType: "conversation",
        resourceId: conversationId,
      }).catch(() => undefined);
    }
    await recordAudit(db, {
      actorUserId: viewer.id,
      action: "group.member.add",
      resourceType: "conversation",
      resourceId: conversationId,
      detail: `count=${invited.length}`,
    });
    await emitConversationUpdated(conversationId, [...existingIds, ...newIds]);
    return { conversation: await serializeConversationById(conversationId, viewer.id) };
  });

  // 移除成员（群主）/ 退群（任意成员）。群主退群时自动转让给最早加入的成员；最后一人退群则解散。
  app.delete("/v1/conversations/:conversationId/members/:userId", async (request) => {
    const viewer = requireAuth(request);
    const params = request.params as { conversationId?: string; userId?: string };
    const conversationId = params.conversationId ?? "";
    const targetId = params.userId ?? "";
    const membership = await getMembership(conversationId, viewer.id);
    requireGroupConversation(membership.conversation.type, "移除群成员");
    const members = await db.conversationMember.findMany({
      where: { conversationId },
      orderBy: { joinedAt: "asc" },
    });
    const target = members.find((member) => member.userId === targetId);
    if (!target) {
      throw new AppError(404, ERROR_CODES.USER_NOT_FOUND, "群成员不存在");
    }
    const memberIds = members.map((member) => member.userId);

    if (targetId === viewer.id) {
      if (membership.role === "owner") {
        const remaining = members.filter((member) => member.userId !== viewer.id);
        if (remaining.length === 0) {
          await db.$transaction([
            db.conversationMember.delete({
              where: { conversationId_userId: { conversationId, userId: viewer.id } },
            }),
            db.conversation.update({
              where: { id: conversationId },
              data: { dissolvedAt: new Date() },
            }),
          ]);
          await recordAudit(db, {
            actorUserId: viewer.id,
            action: "group.dissolve",
            resourceType: "conversation",
            resourceId: conversationId,
          });
          await emitConversationUpdated(conversationId, memberIds);
          return { ok: true, dissolved: true, conversationId };
        }
        const newOwner = remaining[0];
        await db.$transaction([
          db.conversation.update({
            where: { id: conversationId },
            data: { ownerUserId: newOwner.userId },
          }),
          db.conversationMember.update({
            where: { conversationId_userId: { conversationId, userId: newOwner.userId } },
            data: { role: "owner" },
          }),
          db.conversationMember.delete({
            where: { conversationId_userId: { conversationId, userId: viewer.id } },
          }),
        ]);
        await recordAudit(db, {
          actorUserId: viewer.id,
          subjectUserId: newOwner.userId,
          action: "group.member.remove",
          resourceType: "conversation",
          resourceId: conversationId,
          detail: "leave_owner;ownership_transferred",
        });
        await emitConversationUpdated(conversationId, memberIds);
        return { ok: true, dissolved: false, newOwnerUserId: newOwner.userId, conversationId };
      }
      await db.conversationMember.delete({
        where: { conversationId_userId: { conversationId, userId: viewer.id } },
      });
      await recordAudit(db, {
        actorUserId: viewer.id,
        action: "group.member.remove",
        resourceType: "conversation",
        resourceId: conversationId,
        detail: "leave_self",
      });
      await emitConversationUpdated(conversationId, memberIds);
      return { ok: true, dissolved: false, conversationId };
    }

    if (membership.role !== "owner") {
      throw new AppError(403, ERROR_CODES.PERMISSION_DENIED, "仅群主可以移除群成员");
    }
    if (target.role === "owner") {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "不能移除群主");
    }
    await db.conversationMember.delete({
      where: { conversationId_userId: { conversationId, userId: targetId } },
    });
    await recordAudit(db, {
      actorUserId: viewer.id,
      subjectUserId: targetId,
      action: "group.member.remove",
      resourceType: "conversation",
      resourceId: conversationId,
      detail: "removed_by_owner",
    });
    await emitConversationUpdated(conversationId, memberIds);
    return { ok: true, dissolved: false, conversationId };
  });

  // 转让群主（仅群主）。
  app.post("/v1/conversations/:conversationId/transfer", async (request) => {
    const viewer = requireAuth(request);
    const params = request.params as { conversationId?: string };
    const conversationId = params.conversationId ?? "";
    const membership = await getMembership(conversationId, viewer.id);
    requireGroupOwner(membership, "仅群主可以转让群聊");
    const body = request.body as { userId?: unknown };
    const targetId = typeof body.userId === "string" ? body.userId.trim() : "";
    if (!targetId) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "userId 必填");
    }
    if (targetId === viewer.id) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "不能转让给自己");
    }
    const target = await db.conversationMember.findUnique({
      where: { conversationId_userId: { conversationId, userId: targetId } },
    });
    if (!target) {
      throw new AppError(404, ERROR_CODES.USER_NOT_FOUND, "群成员不存在");
    }
    await db.$transaction([
      db.conversation.update({
        where: { id: conversationId },
        data: { ownerUserId: targetId },
      }),
      db.conversationMember.update({
        where: { conversationId_userId: { conversationId, userId: viewer.id } },
        data: { role: "member" },
      }),
      db.conversationMember.update({
        where: { conversationId_userId: { conversationId, userId: targetId } },
        data: { role: "owner" },
      }),
    ]);
    await recordAudit(db, {
      actorUserId: viewer.id,
      subjectUserId: targetId,
      action: "group.transfer",
      resourceType: "conversation",
      resourceId: conversationId,
    });
    const memberIds = await getMemberIds(conversationId);
    await emitConversationUpdated(conversationId, memberIds);
    return { conversation: await serializeConversationById(conversationId, viewer.id) };
  });

  app.get("/v1/conversations/:conversationId/agents", async (request) => {
    const viewer = requireAuth(request);
    const params = request.params as { conversationId?: string };
    const conversationId = params.conversationId ?? "";
    const membership = await getMembership(conversationId, viewer.id);
    if (membership.conversation.type === "group") {
      const memberIds = await getMemberIds(conversationId);
      const agents = await db.agent.findMany({
        where: {
          userId: { in: memberIds },
          status: { not: "deleted" },
          OR: [
            { userId: viewer.id },
            { permissions: { some: { granteeUserId: viewer.id, revokedAt: null } } },
          ],
        },
        include: {
          permissions: {
            where: { granteeUserId: viewer.id, revokedAt: null },
          },
        },
        orderBy: { createdAt: "desc" },
      });
      return agents
        .filter((agent) => {
          if (agent.userId === viewer.id) return true;
          const permission = agent.permissions[0];
          if (!permission) return false;
          try {
            return (JSON.parse(permission.allowedTypes) as string[]).includes("text");
          } catch {
            return false;
          }
        })
        .map((agent) => ({
          id: agent.id,
          displayName: agent.displayName,
          provider: agent.provider,
          status: agent.status === "online" ? "online" : "offline",
          isDefaultReceiver: agent.isDefaultReceiver,
          deviceId: agent.deviceId,
          sharedWithViewer: true,
          ownerUserId: agent.userId,
        }));
    }
    const peerId = await getMessagePeerId(conversationId, viewer.id);
    const agents = await db.agent.findMany({
      where: {
        userId: peerId,
        status: { not: "deleted" },
        permissions: {
          some: { granteeUserId: viewer.id, revokedAt: null },
        },
      },
      include: {
        permissions: {
          where: { granteeUserId: viewer.id, revokedAt: null },
        },
      },
      orderBy: { createdAt: "desc" },
    });
    return agents.map((agent) => ({
      id: agent.id,
      displayName: agent.displayName,
      provider: agent.provider,
      status: agent.status === "online" ? "online" : "offline",
      isDefaultReceiver: agent.isDefaultReceiver,
      deviceId: agent.deviceId,
      sharedWithViewer: true,
      ownerUserId: agent.userId,
    }));
  });

  app.get("/v1/conversations/:conversationId/messages", async (request) => {
    const viewer = requireAuth(request);
    const params = request.params as { conversationId?: string };
    const query = request.query as { before?: string; after?: string; limit?: string };
    const conversationId = params.conversationId ?? "";
    await getMembership(conversationId, viewer.id);

    const limit = query.limit ? Number.parseInt(query.limit, 10) : 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "limit 必须在 1 到 100 之间");
    }
    let before: number | undefined;
    let after: number | undefined;
    if (query.before) {
      before = Number.parseInt(query.before, 10);
      if (!Number.isInteger(before) || before < 1) {
        throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "before 游标无效");
      }
    }
    if (query.after) {
      after = Number.parseInt(query.after, 10);
      if (!Number.isInteger(after) || after < 0) {
        throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "after 游标无效");
      }
    }

    const rows = await db.message.findMany({
      where: {
        conversationId,
        ...(before === undefined ? {} : { sequence: { lt: before } }),
        ...(after === undefined ? {} : { sequence: { gt: after } }),
      },
      include: {
        sender: { select: { handle: true, nickname: true } },
        targetAgent: { select: { displayName: true } },
        attachments: { orderBy: { createdAt: "asc" } },
      },
      orderBy: { sequence: after === undefined ? "desc" : "asc" },
      take: limit + 1,
    });
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const messages = (after === undefined ? [...pageRows].reverse() : pageRows).map(toMessageDTO);
    return {
      messages,
      hasMore,
      nextBefore: hasMore && after === undefined ? messages[0]?.sequence ?? null : null,
      nextAfter: hasMore && after !== undefined ? messages.at(-1)?.sequence ?? null : null,
    };
  });

  app.post("/v1/conversations/:conversationId/messages", async (request, reply) => {
    const sender = requireAuth(request);
    const params = request.params as { conversationId?: string };
    const body = request.body as {
      type?: string;
      body?: string;
      clientMessageId?: string;
      targetAgentId?: string;
      attachmentId?: string;
      attachmentIds?: unknown;
    };
    const conversationId = params.conversationId ?? "";
    const membership = await getMembership(conversationId, sender.id);
    const isGroup = membership.conversation.type === "group";

    const messageType = body.type ?? "text";
    if (messageType !== "text" && messageType !== "attachment") {
      await recordAudit(db, {
        actorUserId: sender.id,
        action: "message.send",
        resourceType: "conversation",
        resourceId: conversationId,
        decision: "deny",
        detail: `unsupported message type ${body.type}`,
      });
      throw new AppError(400, ERROR_CODES.MESSAGE_TYPE_NOT_ALLOWED, "仅支持普通文本或附件消息");
    }
    const isAttachment = messageType === "attachment";
    const text = body.body?.trim() ?? "";
    if (isAttachment) {
      if (text.length > 2000) {
        throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "附件说明不能超过 2000 个字符");
      }
      if (body.targetAgentId) {
        throw new AppError(400, ERROR_CODES.MESSAGE_TYPE_NOT_ALLOWED, "附件消息仅支持发送给好友本人");
      }
    } else if (!text || text.length > MAX_MESSAGE_LENGTH) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, `消息正文必须在 1 到 ${MAX_MESSAGE_LENGTH} 个字符之间`);
    }
    const clientMessageId = body.clientMessageId?.trim();
    if (!clientMessageId || clientMessageId.length > 128) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "clientMessageId 必填且不超过 128 字符");
    }
    if (!consume(`message-send:${sender.id}`, 120, 60 * 1000)) {
      throw new AppError(429, ERROR_CODES.RATE_LIMITED, "消息发送过于频繁，请稍后再试");
    }

    let peerId: string | null = null;
    let memberIds: string[] = [];
    let groupMembers: Array<{ userId: string; nickname: string }> = [];
    if (isGroup) {
      const rows = await db.conversationMember.findMany({
        where: { conversationId },
        orderBy: { joinedAt: "asc" },
        select: { userId: true, user: { select: { nickname: true } } },
      });
      groupMembers = rows.map((row) => ({ userId: row.userId, nickname: row.user.nickname }));
      memberIds = rows.map((row) => row.userId);
    } else {
      peerId = await getMessagePeerId(conversationId, sender.id);
      if (await hasBlockBetween(sender.id, peerId)) {
        throw new AppError(403, ERROR_CODES.USER_BLOCKED, "无法向该用户发送消息");
      }
      if (!(await areFriends(sender.id, peerId))) {
        throw new AppError(403, ERROR_CODES.FRIEND_REQUIRED, "好友关系已不存在");
      }
      if (!isAttachment && body.targetAgentId) {
        await validateTargetAgent(body.targetAgentId, sender.id, peerId);
      }
    }
    if (isGroup && !isAttachment && body.targetAgentId) {
      await validateGroupTargetAgent(body.targetAgentId, sender.id, memberIds);
    }

    let attachmentIdsToBind: string[] = [];
    if (isAttachment) {
      const rawIds = body.attachmentIds !== undefined
        ? body.attachmentIds
        : body.attachmentId !== undefined && body.attachmentId.trim() !== ""
          ? [body.attachmentId]
          : [];
      if (!Array.isArray(rawIds) || rawIds.length === 0) {
        throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "附件消息至少需要一个附件");
      }
      if (rawIds.length > MAX_ATTACHMENTS_PER_MESSAGE) {
        throw new AppError(
          400,
          ERROR_CODES.VALIDATION_ERROR,
          `每条消息最多携带 ${MAX_ATTACHMENTS_PER_MESSAGE} 个附件`,
        );
      }
      const parsedIds: string[] = [];
      for (const item of rawIds) {
        if (typeof item !== "string" || !item.trim() || item.trim().length > 128) {
          throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "附件标识无效");
        }
        const id = item.trim();
        if (parsedIds.includes(id)) {
          throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "同一附件不能重复携带");
        }
        parsedIds.push(id);
      }
      const attachments = await db.attachment.findMany({ where: { id: { in: parsedIds } } });
      if (
        attachments.length !== parsedIds.length ||
        attachments.some((item) => item.uploaderUserId !== sender.id || item.messageId !== null)
      ) {
        throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "附件不存在、不属于当前用户或已被使用");
      }
      attachmentIdsToBind = parsedIds;
    }

    const existing = await findExistingMessage(conversationId, sender.id, clientMessageId);
    if (existing) {
      return { message: toMessageDTO(existing), duplicate: true };
    }

    // 群聊文本消息解析 @昵称 提及（最多 MAX_GROUP_MENTIONS 人，不包含自己）。
    let mentionUserIds: string[] = [];
    if (isGroup && !isAttachment) {
      const mentionPattern = /@([^\s@，。、;；!！?？）(（）]{1,32})/g;
      const found = new Set<string>();
      for (const match of text.matchAll(mentionPattern)) {
        const target = groupMembers.find(
          (member) => member.nickname === match[1] && member.userId !== sender.id,
        );
        if (target) found.add(target.userId);
      }
      mentionUserIds = [...found].slice(0, MAX_GROUP_MENTIONS);
    }

    try {
      const message = await db.$transaction(async (tx) => {
        const lastMessage = await tx.message.findFirst({
          where: { conversationId },
          orderBy: { sequence: "desc" },
          select: { sequence: true },
        });
        const created = await tx.message.create({
          data: {
            conversationId,
            sequence: (lastMessage?.sequence ?? 0) + 1,
            senderUserId: sender.id,
            recipientUserId: isGroup ? null : peerId,
            targetAgentId: isAttachment ? null : body.targetAgentId ?? null,
            type: messageType,
            body: text,
            clientMessageId,
            mentions: mentionUserIds.length ? JSON.stringify(mentionUserIds) : null,
            deliveryState: "accepted",
          },
        });
        for (const attachmentId of attachmentIdsToBind) {
          const claimed = await tx.attachment.updateMany({
            where: { id: attachmentId, messageId: null },
            data: { messageId: created.id },
          });
          if (claimed.count !== 1) {
            throw new AppError(409, ERROR_CODES.MESSAGE_DUPLICATE, "附件已被其他消息使用");
          }
        }
        await tx.conversation.update({
          where: { id: conversationId },
          data: { lastMessageAt: created.createdAt },
        });
        return tx.message.findUniqueOrThrow({
          where: { id: created.id },
          include: {
            sender: { select: { handle: true, nickname: true } },
            targetAgent: { select: { displayName: true } },
            attachments: { orderBy: { createdAt: "asc" } },
          },
        });
      });
      const dto = toMessageDTO(message);
      const recipientIds = isGroup ? memberIds : [sender.id, peerId as string];
      for (const recipientId of new Set(recipientIds)) {
        emitToUser(recipientId, { kind: "conversation.message", conversationId, message: dto });
      }
      if (message.targetAgentId) {
        await deliverMessageToAgent(message.id).catch(() => {
          // 发送异常不回滚已持久化消息；网关重连时会重新投递。
        });
      }
      await recordAudit(db, {
        actorUserId: sender.id,
        subjectUserId: isGroup ? undefined : peerId ?? undefined,
        action: "message.send",
        resourceType: "message",
        resourceId: message.id,
        detail: isGroup
          ? `group;${isAttachment ? `attachment:${attachmentIdsToBind.length}` : "text"}`
          : isAttachment
            ? `attachment:${attachmentIdsToBind.length}`
            : undefined,
      });
      if (mentionUserIds.length) {
        const actor = await db.user.findUnique({
          where: { id: sender.id },
          select: { nickname: true },
        });
        for (const mentionUserId of mentionUserIds) {
          await createNotification({
            userId: mentionUserId,
            type: "message_mention",
            title: `「${membership.conversation.title ?? "群聊"}」中提到了你`,
            body: `${actor?.nickname ?? "群成员"}：${text.slice(0, 80)}`,
            resourceType: "conversation",
            resourceId: conversationId,
          }).catch(() => undefined);
        }
      }
      reply.code(201);
      return { message: dto, duplicate: false };
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        const duplicate = await findExistingMessage(conversationId, sender.id, clientMessageId);
        if (duplicate) {
          return { message: toMessageDTO(duplicate), duplicate: true };
        }
      }
      throw error;
    }
  });

  app.post("/v1/conversations/:conversationId/read-receipts", async (request) => {
    const viewer = requireAuth(request);
    const params = request.params as { conversationId?: string };
    const body = request.body as { lastReadSequence?: number };
    const conversationId = params.conversationId ?? "";
    await getMembership(conversationId, viewer.id);
    const lastReadSequence =
      typeof body.lastReadSequence === "number" ? body.lastReadSequence : Number.NaN;
    if (!Number.isInteger(lastReadSequence) || lastReadSequence < 1) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "lastReadSequence 必须为正整数");
    }
    const target = await db.message.findFirst({
      where: { conversationId, sequence: lastReadSequence },
      select: { sequence: true },
    });
    if (!target) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "已读位置对应的消息不存在");
    }
    const membership = await db.conversationMember.updateMany({
      where: {
        conversationId,
        userId: viewer.id,
        lastReadSequence: { lt: lastReadSequence },
      },
      data: { lastReadSequence },
    });
    if (membership.count > 0) {
      const others = (await getMemberIds(conversationId)).filter((id) => id !== viewer.id);
      for (const userId of others) {
        emitToUser(userId, {
          kind: "conversation.read",
          conversationId,
          userId: viewer.id,
          lastReadSequence,
        });
      }
    }
    return { lastReadSequence };
  });
}
