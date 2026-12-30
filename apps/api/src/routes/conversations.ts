import { Prisma } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import { ERROR_CODES, PROVIDER_AVAILABILITY, type MessageDTO } from "@mesh/contracts";
import { db } from "../db.js";
import { AppError } from "../errors.js";
import { requireAuth } from "../auth/session.js";
import { recordAudit } from "../services/audit.js";
import { consume } from "../services/rate-limit.js";
import { emitToUser } from "../services/realtime.js";
import { deliverMessageToAgent } from "../services/agent-messages.js";
import { areFriends, hasBlockBetween, ensureDirectConversation, toProfile } from "./friends.js";

const MAX_MESSAGE_LENGTH = 8000;
const MESSAGE_PREVIEW_LENGTH = 120;

type ConversationMemberRow = {
  conversationId: string;
  userId: string;
  lastReadSequence: number;
};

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
  createdAt: Date;
};

function toMessageDTO(message: MessageRow): MessageDTO {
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
    deliveryState: message.deliveryState as MessageDTO["deliveryState"],
    correlationId: message.correlationId,
    createdAt: message.createdAt.toISOString(),
  };
}

async function getMembership(conversationId: string, userId: string): Promise<ConversationMemberRow> {
  const membership = await db.conversationMember.findUnique({
    where: { conversationId_userId: { conversationId, userId } },
    include: { conversation: true },
  });
  if (!membership || membership.conversation.type !== "direct") {
    throw new AppError(404, ERROR_CODES.CONVERSATION_NOT_FOUND, "会话不存在");
  }
  return membership;
}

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
    include: { targetAgent: { select: { displayName: true } } },
  });
}

async function validateTargetAgent(
  agentId: string,
  senderId: string,
  peerId: string,
): Promise<void> {
  const agent = await db.agent.findUnique({ where: { id: agentId } });
  if (!agent || agent.userId !== peerId || agent.status === "deleted") {
    throw new AppError(404, ERROR_CODES.AGENT_NOT_FOUND, "目标 Agent 不存在");
  }
  const availability = PROVIDER_AVAILABILITY[agent.provider as keyof typeof PROVIDER_AVAILABILITY];
  if (!availability?.available) {
    throw new AppError(422, ERROR_CODES.PROVIDER_NOT_AVAILABLE, `${availability?.label ?? "该 Provider"} 当前不可用`);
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

export function registerConversationRoutes(app: FastifyInstance): void {
  app.get("/v1/conversations", async (request) => {
    const viewer = requireAuth(request);
    const memberships = await db.conversationMember.findMany({
      where: { userId: viewer.id, conversation: { type: "direct" } },
      include: {
        conversation: {
          include: { members: { include: { user: true } } },
        },
      },
      orderBy: { conversation: { lastMessageAt: "desc" } },
    });
    return Promise.all(
      memberships.map(async (membership) => {
        const peerMember = membership.conversation.members.find(
          (member) => member.userId !== viewer.id,
        );
        if (!peerMember) {
          throw new AppError(500, ERROR_CODES.INTERNAL_ERROR, "会话成员数据异常");
        }
        const [latestMessage, unreadCount] = await Promise.all([
          db.message.findFirst({
            where: { conversationId: membership.conversationId },
            orderBy: { sequence: "desc" },
            select: { body: true, createdAt: true },
          }),
          db.message.count({
            where: {
              conversationId: membership.conversationId,
              sequence: { gt: membership.lastReadSequence },
              senderUserId: { not: viewer.id },
            },
          }),
        ]);
        const profile = toProfile(peerMember.user, viewer.id);
        return {
          id: membership.conversationId,
          peer: profile,
          peerPresence: profile.online === true ? "online" : "offline",
          lastMessageAt: latestMessage?.createdAt.toISOString() ?? null,
          lastMessagePreview: latestMessage
            ? latestMessage.body.slice(0, MESSAGE_PREVIEW_LENGTH)
            : null,
          unreadCount,
        };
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
    return { conversationId, peer: toProfile(peer, viewer.id) };
  });

  app.get("/v1/conversations/:conversationId/agents", async (request) => {
    const viewer = requireAuth(request);
    const params = request.params as { conversationId?: string };
    const conversationId = params.conversationId ?? "";
    await getMembership(conversationId, viewer.id);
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
      include: { targetAgent: { select: { displayName: true } } },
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
    };
    const conversationId = params.conversationId ?? "";
    await getMembership(conversationId, sender.id);

    if ((body.type ?? "text") !== "text") {
      await recordAudit(db, {
        actorUserId: sender.id,
        action: "message.send",
        resourceType: "conversation",
        resourceId: conversationId,
        decision: "deny",
        detail: `unsupported message type ${body.type}`,
      });
      throw new AppError(400, ERROR_CODES.MESSAGE_TYPE_NOT_ALLOWED, "MVP 仅支持普通文本消息");
    }
    const text = body.body?.trim() ?? "";
    if (!text || text.length > MAX_MESSAGE_LENGTH) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, `消息正文必须在 1 到 ${MAX_MESSAGE_LENGTH} 个字符之间`);
    }
    const clientMessageId = body.clientMessageId?.trim();
    if (!clientMessageId || clientMessageId.length > 128) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "clientMessageId 必填且不超过 128 字符");
    }
    if (!consume(`message-send:${sender.id}`, 120, 60 * 1000)) {
      throw new AppError(429, ERROR_CODES.RATE_LIMITED, "消息发送过于频繁，请稍后再试");
    }

    const peerId = await getMessagePeerId(conversationId, sender.id);
    if (await hasBlockBetween(sender.id, peerId)) {
      throw new AppError(403, ERROR_CODES.USER_BLOCKED, "无法向该用户发送消息");
    }
    if (!(await areFriends(sender.id, peerId))) {
      throw new AppError(403, ERROR_CODES.FRIEND_REQUIRED, "好友关系已不存在");
    }
    if (body.targetAgentId) {
      await validateTargetAgent(body.targetAgentId, sender.id, peerId);
    }

    const existing = await findExistingMessage(conversationId, sender.id, clientMessageId);
    if (existing) {
      return { message: toMessageDTO(existing), duplicate: true };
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
            recipientUserId: peerId,
            targetAgentId: body.targetAgentId ?? null,
            type: "text",
            body: text,
            clientMessageId,
            deliveryState: "accepted",
          },
          include: { targetAgent: { select: { displayName: true } } },
        });
        await tx.conversation.update({
          where: { id: conversationId },
          data: { lastMessageAt: created.createdAt },
        });
        return created;
      });
      const dto = toMessageDTO(message);
      emitToUser(sender.id, { kind: "conversation.message", conversationId, message: dto });
      emitToUser(peerId, { kind: "conversation.message", conversationId, message: dto });
      if (message.targetAgentId) {
        await deliverMessageToAgent(message.id).catch(() => {
          // 发送异常不回滚已持久化消息；网关重连时会重新投递。
        });
      }
      await recordAudit(db, {
        actorUserId: sender.id,
        subjectUserId: peerId,
        action: "message.send",
        resourceType: "message",
        resourceId: message.id,
      });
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
      const peerId = await getMessagePeerId(conversationId, viewer.id);
      emitToUser(peerId, {
        kind: "conversation.read",
        conversationId,
        userId: viewer.id,
        lastReadSequence,
      });
    }
    return { lastReadSequence };
  });
}
