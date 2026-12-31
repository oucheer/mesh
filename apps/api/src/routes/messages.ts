import type { FastifyInstance } from "fastify";
import { ERROR_CODES, type MessageDTO, type MessageSearchResultDTO } from "@mesh/contracts";
import { db } from "../db.js";
import { AppError } from "../errors.js";
import { requireAuth } from "../auth/session.js";
import { recordAudit } from "../services/audit.js";
import { emitToUser } from "../services/realtime.js";
import { toProfileForViewer } from "./friends.js";

const RECALL_WINDOW_MS = 2 * 60 * 1000;
const RECALLED_BODY = "消息已撤回";

export function registerMessageRoutes(app: FastifyInstance): void {
  app.get("/v1/messages/search", async (request) => {
    const viewer = requireAuth(request);
    const query = request.query as { q?: string; limit?: string };
    const keyword = (query.q ?? "").trim();
    if (!keyword || keyword.length > 100) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "搜索关键词必须在 1 到 100 个字符之间");
    }
    const limit = query.limit ? Number.parseInt(query.limit, 10) : 20;
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "limit 必须在 1 到 50 之间");
    }
    const memberships = await db.conversationMember.findMany({
      where: { userId: viewer.id, conversation: { dissolvedAt: null } },
      select: { conversationId: true },
    });
    const conversationIds = memberships.map((item) => item.conversationId);
    if (conversationIds.length === 0) return [] as MessageSearchResultDTO[];
    const rows = await db.message.findMany({
      where: {
        conversationId: { in: conversationIds },
        recalledAt: null,
        body: { contains: keyword },
        type: { in: ["text", "agent_reply", "task_request", "task_update"] },
      },
      orderBy: { createdAt: "desc" },
      take: limit,
      include: { sender: { select: { nickname: true } } },
    });
    const conversations = await db.conversation.findMany({
      where: { id: { in: [...new Set(rows.map((row) => row.conversationId))] } },
      include: { members: { include: { user: true } } },
    });
    const metaByConversation = new Map<string, {
      type: "direct" | "group";
      title: string | null;
      peer: Awaited<ReturnType<typeof toProfileForViewer>> | null;
    }>();
    for (const conversation of conversations) {
      const type = conversation.type === "group" ? "group" : "direct";
      let peer: Awaited<ReturnType<typeof toProfileForViewer>> | null = null;
      if (type === "direct") {
        const peerMember = conversation.members.find((member) => member.userId !== viewer.id);
        if (!peerMember) continue;
        peer = await toProfileForViewer(peerMember.user, viewer.id);
      }
      metaByConversation.set(conversation.id, {
        type,
        title: type === "group" ? conversation.title?.trim() || "群聊" : null,
        peer,
      });
    }
    return rows
      .map((row): MessageSearchResultDTO | null => {
        const meta = metaByConversation.get(row.conversationId);
        if (!meta) return null;
        if (meta.type === "direct" && !meta.peer) return null;
        return {
          id: row.id,
          conversationId: row.conversationId,
          sequence: row.sequence,
          senderUserId: row.senderUserId,
          senderNickname: row.sender?.nickname ?? null,
          type: row.type as MessageSearchResultDTO["type"],
          body: row.body,
          createdAt: row.createdAt.toISOString(),
          peer: meta.peer,
          conversationType: meta.type,
          conversationTitle: meta.title,
        };
      })
      .filter((item): item is MessageSearchResultDTO => item !== null);
  });

  app.post("/v1/messages/:messageId/recall", async (request) => {
    const viewer = requireAuth(request);
    const params = request.params as { messageId?: string };
    const message = await db.message.findUnique({
      where: { id: params.messageId ?? "" },
      include: {
        targetAgent: { select: { displayName: true } },
        conversation: { include: { members: { select: { userId: true } } } },
      },
    });
    if (!message || message.conversation.dissolvedAt) {
      throw new AppError(404, ERROR_CODES.CONVERSATION_NOT_FOUND, "消息不存在");
    }
    const memberIds = message.conversation.members.map((member) => member.userId);
    if (!memberIds.includes(viewer.id)) {
      throw new AppError(404, ERROR_CODES.CONVERSATION_NOT_FOUND, "消息不存在");
    }
    if (message.senderUserId !== viewer.id) {
      throw new AppError(403, ERROR_CODES.PERMISSION_DENIED, "只能撤回自己发送的消息");
    }
    if (message.type !== "text") {
      throw new AppError(400, ERROR_CODES.MESSAGE_TYPE_NOT_ALLOWED, "仅普通文本消息支持撤回");
    }
    if (message.recalledAt) {
      return { message: toDTO(message), alreadyRecalled: true };
    }
    if (Date.now() - message.createdAt.getTime() > RECALL_WINDOW_MS) {
      throw new AppError(409, ERROR_CODES.MESSAGE_EXPIRED, "超过 2 分钟撤回时间窗，无法撤回");
    }
    const updated = await db.message.update({
      where: { id: message.id },
      data: { body: RECALLED_BODY, recalledAt: new Date() },
      include: {
        sender: { select: { handle: true, nickname: true } },
        targetAgent: { select: { displayName: true } },
      },
    });
    const dto = toDTO(updated);
    for (const memberId of memberIds) {
      emitToUser(memberId, {
        kind: "message.updated",
        conversationId: updated.conversationId,
        message: dto,
      });
    }
    await recordAudit(db, {
      actorUserId: viewer.id,
      action: "message.recall",
      resourceType: "message",
      resourceId: message.id,
    });
    return { message: dto, alreadyRecalled: false };
  });
}

type MessageWithAgent = {
  id: string;
  conversationId: string;
  sequence: number;
  senderUserId: string;
  recipientUserId: string | null;
  sender?: { handle: string; nickname: string } | null;
  targetAgentId: string | null;
  targetAgent: { displayName: string } | null;
  type: string;
  body: string;
  deliveryState: string;
  correlationId: string | null;
  recalledAt: Date | null;
  createdAt: Date;
};

function toDTO(message: MessageWithAgent): MessageDTO {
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
    createdAt: message.createdAt.toISOString(),
  };
}
