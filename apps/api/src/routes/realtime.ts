import type { FastifyInstance } from "fastify";
import type { WebSocket } from "ws";
import type { GatewayInboundEvent } from "@mesh/contracts";
import { db } from "../db.js";
import { AppError } from "../errors.js";
import { verifySessionToken } from "../auth/tokens.js";
import { hashOpaqueToken } from "../auth/opaque.js";
import { addUserSocket, getDeviceSocket, removeDeviceSocket, removeUserSocket, setDeviceSocket, emitToUser } from "../services/realtime.js";
import { createAgentReply, deliverPendingMessages } from "../services/agent-messages.js";

async function authenticateBrowserSocket(token: string | undefined): Promise<string> {
  if (!token) throw new AppError(401, "AUTH_REQUIRED", "未登录");
  const claims = await verifySessionToken(token);
  const session = await db.session.findUnique({ where: { id: claims.sid } });
  if (!session || session.revokedAt || session.userId !== claims.sub || session.expiresAt < new Date()) {
    throw new AppError(401, "AUTH_EXPIRED", "登录状态已失效，请重新登录");
  }
  return claims.sub;
}

async function authenticateDeviceSocket(token: string | undefined) {
  if (!token) throw new AppError(401, "AUTH_REQUIRED", "设备未认证");
  const device = await db.device.findUnique({ where: { tokenHash: hashOpaqueToken(token) } });
  if (!device || device.revokedAt || device.status !== "active") {
    throw new AppError(401, "AUTH_EXPIRED", "设备凭证无效或已撤销");
  }
  return device;
}

function closeUnauthorized(socket: WebSocket): void {
  socket.close(1008, "未授权");
}

export function registerRealtimeRoutes(app: FastifyInstance): void {
  app.get("/v1/ws", { websocket: true }, async (socket, request) => {
    request.ws = false;
    const query = request.query as { token?: string };
    try {
      const userId = await authenticateBrowserSocket(query.token);
      addUserSocket(userId, socket);
      socket.on("close", () => removeUserSocket(userId, socket));
    } catch {
      closeUnauthorized(socket);
      return;
    }
  });

  app.get("/v1/ws/gateway", { websocket: true }, async (socket, request) => {
    request.ws = false;
    const query = request.query as { token?: string };
    let device: Awaited<ReturnType<typeof authenticateDeviceSocket>>;
    try {
      device = await authenticateDeviceSocket(query.token);
    } catch {
      closeUnauthorized(socket);
      return;
    }

    const previousSocket = getDeviceSocket(device.id);
    if (previousSocket && previousSocket !== socket) previousSocket.close(1000, "replaced");
    setDeviceSocket(device.id, socket);
    await db.device.update({
      where: { id: device.id },
      data: { lastSeenAt: new Date() },
    });

    let pendingMessageIds: string[] = [];
    try {
      const pendingMessages = await db.message.findMany({
        where: {
          deliveryState: { in: ["accepted", "queued"] },
          targetAgent: { deviceId: device.id, status: { not: "deleted" } },
        },
        orderBy: { sequence: "asc" },
        select: { id: true },
      });
      pendingMessageIds = pendingMessages.map((message) => message.id);
    } catch (error) {
      request.log.error({ err: error }, "读取 Gateway 待投递消息失败");
    }
    socket.send(JSON.stringify({
      kind: "ready",
      deviceId: device.id,
      pendingMessageIds,
    }));
    await deliverPendingMessages(device.id);

    socket.on("message", async (raw: unknown) => {
      let event: GatewayInboundEvent;
      try {
        event = JSON.parse(String(raw)) as GatewayInboundEvent;
      } catch {
        return;
      }
      if (event.kind === "heartbeat") {
        await db.device.update({
          where: { id: device.id },
          data: { lastSeenAt: new Date() },
        });
        return;
      }
      if (event.kind === "agent_status") {
        const agent = await db.agent.findFirst({
          where: { id: event.agentId, deviceId: device.id },
        });
        if (agent) {
          await db.agent.update({
            where: { id: agent.id },
            data: { status: event.status, lastSeenAt: new Date() },
          });
          emitToUser(agent.userId, { kind: "agent.updated", agentId: agent.id });
        }
        return;
      }
      if (event.kind === "ack") {
        const message = await db.message.findUnique({
          where: { id: event.messageId },
          include: { targetAgent: { select: { deviceId: true } } },
        });
        if (message?.targetAgent?.deviceId === device.id) {
          await db.message.update({
            where: { id: message.id },
            data: { deliveryState: event.state },
          });
          emitToUser(message.senderUserId, {
            kind: "message.state",
            messageId: message.id,
            conversationId: message.conversationId,
            deliveryState: event.state,
          });
          if (message.recipientUserId) {
            emitToUser(message.recipientUserId, {
              kind: "message.state",
              messageId: message.id,
              conversationId: message.conversationId,
              deliveryState: event.state,
            });
          }
        }
      }
      if (event.kind === "agent_reply") {
        const originalMessage = await db.message.findUnique({
          where: { id: event.messageId },
          include: { targetAgent: true },
        });
        const agent = originalMessage?.targetAgent;
        if (originalMessage && agent && agent.id === event.agentId && agent.deviceId === device.id) {
          await db.message.update({
            where: { id: originalMessage.id },
            data: { deliveryState: "processing" },
          });
          await createAgentReply(originalMessage, agent, event.body);
        }
      }
    });

    socket.on("close", async () => {
      if (getDeviceSocket(device.id) !== socket) return;
      removeDeviceSocket(device.id, socket);
      await db.agent.updateMany({
        where: { deviceId: device.id },
        data: { status: "offline" },
      });
      await db.device.update({
        where: { id: device.id },
        data: { lastSeenAt: new Date() },
      });
    });
  });
}
