import type { MessageDTO } from "@mesh/contracts";
import { db } from "../db.js";
import { emitToUser, getDeviceSocket } from "./realtime.js";

type OriginalMessage = {
  id: string;
  conversationId: string;
  senderUserId: string;
  recipientUserId: string | null;
  body: string;
};

type AgentInstance = {
  id: string;
  userId: string;
  displayName: string;
};

type CreatedMessage = {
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
  createdAt: Date;
};

function toMessageDTO(message: CreatedMessage): MessageDTO {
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
    createdAt: message.createdAt.toISOString(),
  };
}

async function listConversationMemberIds(conversationId: string): Promise<string[]> {
  const members = await db.conversationMember.findMany({
    where: { conversationId },
    select: { userId: true },
  });
  return members.map((member) => member.userId);
}

/** 会话内广播：私聊覆盖双方，群聊覆盖当前全部成员（含 Agent 所有者）。 */
async function broadcastMessageState(
  message: { id: string; conversationId: string; senderUserId: string; recipientUserId: string | null },
  deliveryState: MessageDTO["deliveryState"],
): Promise<void> {
  const memberIds = await listConversationMemberIds(message.conversationId);
  const targets = new Set<string>([
    message.senderUserId,
    ...(message.recipientUserId ? [message.recipientUserId] : []),
    ...memberIds,
  ]);
  for (const userId of targets) {
    emitToUser(userId, {
      kind: "message.state",
      messageId: message.id,
      conversationId: message.conversationId,
      deliveryState,
    });
  }
}

export async function createAgentReply(
  originalMessage: OriginalMessage,
  agent: AgentInstance,
  body: string,
): Promise<void> {
  const replyBody = body.trim().slice(0, 8000);
  if (!replyBody) return;

  // Gateway 重连可能重复上报同一回复，这里按原始消息与 Agent 去重。
  const duplicate = await db.message.findFirst({
    where: {
      conversationId: originalMessage.conversationId,
      type: "agent_reply",
      correlationId: originalMessage.id,
      targetAgentId: agent.id,
    },
    select: { id: true },
  });
  if (duplicate) return;

  const reply = await db.$transaction(async (tx) => {
    const lastMessage = await tx.message.findFirst({
      where: { conversationId: originalMessage.conversationId },
      orderBy: { sequence: "desc" },
      select: { sequence: true },
    });
    const created = await tx.message.create({
      data: {
        conversationId: originalMessage.conversationId,
        sequence: (lastMessage?.sequence ?? 0) + 1,
        senderUserId: agent.userId,
        recipientUserId: originalMessage.senderUserId,
        targetAgentId: agent.id,
        type: "agent_reply",
        body: replyBody,
        deliveryState: "accepted",
        correlationId: originalMessage.id,
      },
      include: {
        sender: { select: { handle: true, nickname: true } },
        targetAgent: { select: { displayName: true } },
      },
    });
    await tx.conversation.update({
      where: { id: originalMessage.conversationId },
      data: { lastMessageAt: created.createdAt },
    });
    return created;
  });
  const dto = toMessageDTO(reply);
  const memberIds = await listConversationMemberIds(originalMessage.conversationId);
  const targets = new Set<string>([
    originalMessage.senderUserId,
    ...(originalMessage.recipientUserId ? [originalMessage.recipientUserId] : []),
    ...memberIds,
  ]);
  for (const userId of targets) {
    emitToUser(userId, {
      kind: "conversation.message",
      conversationId: originalMessage.conversationId,
      message: dto,
    });
  }
}

export async function deliverMessageToAgent(messageId: string): Promise<void> {
  const message = await db.message.findUnique({
    where: { id: messageId },
    include: {
      sender: { select: { handle: true } },
      targetAgent: true,
    },
  });
  const agent = message?.targetAgent;
  if (!message || !agent || agent.status === "deleted") return;

  if (agent.provider === "echo") {
    await db.message.update({
      where: { id: message.id },
      data: { deliveryState: "processing" },
    });
    await broadcastMessageState(message, "processing");
    await createAgentReply(message, agent, `Echo: ${message.body}`);
    return;
  }

  const socket = agent.deviceId ? getDeviceSocket(agent.deviceId) : undefined;
  if (!socket) {
    if (message.deliveryState !== "queued") {
      await db.message.update({
        where: { id: message.id },
        data: { deliveryState: "queued" },
      });
      await broadcastMessageState(message, "queued");
    }
    return;
  }

  if (message.deliveryState !== "queued") {
    await db.message.update({
      where: { id: message.id },
      data: { deliveryState: "queued" },
    });
    await broadcastMessageState(message, "queued");
  }
  socket.send(JSON.stringify({
    kind: "deliver",
    messageId: message.id,
    conversationId: message.conversationId,
    agentId: agent.id,
    senderHandle: message.sender.handle,
    body: message.body,
    clientMessageId: message.clientMessageId,
  }));
}

export async function deliverPendingMessages(deviceId: string): Promise<void> {
  const pending = await db.message.findMany({
    where: {
      deliveryState: { in: ["accepted", "queued"] },
      targetAgent: { deviceId, status: { not: "deleted" } },
    },
    orderBy: { sequence: "asc" },
    select: { id: true },
  });
  for (const message of pending) {
    await deliverMessageToAgent(message.id);
  }
}
