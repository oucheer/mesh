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
      include: { targetAgent: { select: { displayName: true } } },
    });
    await tx.conversation.update({
      where: { id: originalMessage.conversationId },
      data: { lastMessageAt: created.createdAt },
    });
    return created;
  });
  const dto = toMessageDTO(reply);
  emitToUser(originalMessage.senderUserId, {
    kind: "conversation.message",
    conversationId: originalMessage.conversationId,
    message: dto,
  });
  if (originalMessage.recipientUserId) {
    emitToUser(originalMessage.recipientUserId, {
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
    emitToUser(message.senderUserId, {
      kind: "message.state",
      messageId: message.id,
      conversationId: message.conversationId,
      deliveryState: "processing",
    });
    if (message.recipientUserId) {
      emitToUser(message.recipientUserId, {
        kind: "message.state",
        messageId: message.id,
        conversationId: message.conversationId,
        deliveryState: "processing",
      });
    }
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
      emitToUser(message.senderUserId, {
        kind: "message.state",
        messageId: message.id,
        conversationId: message.conversationId,
        deliveryState: "queued",
      });
      if (message.recipientUserId) {
        emitToUser(message.recipientUserId, {
          kind: "message.state",
          messageId: message.id,
          conversationId: message.conversationId,
          deliveryState: "queued",
        });
      }
    }
    return;
  }

  if (message.deliveryState !== "queued") {
    await db.message.update({
      where: { id: message.id },
      data: { deliveryState: "queued" },
    });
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
