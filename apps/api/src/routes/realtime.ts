import type { FastifyInstance } from "fastify";
import type { WebSocket } from "ws";
import {
  isValidAgentProvider,
  normalizeAgentProvider,
  type DiscoveredAgentReport,
  type GatewayInboundEvent,
} from "@mesh/contracts";
import { db } from "../db.js";
import { AppError } from "../errors.js";
import { verifySessionToken } from "../auth/tokens.js";
import { authenticateDeviceToken } from "../auth/device.js";
import { addUserSocket, getDeviceSocket, removeDeviceSocket, removeUserSocket, setDeviceSocket, emitToUser } from "../services/realtime.js";
import { createAgentReply, deliverPendingMessages } from "../services/agent-messages.js";
import { deliverPendingTasks, expireStaleTasks, handleGatewayTaskUpdate } from "../services/tasks.js";

async function authenticateBrowserSocket(token: string | undefined): Promise<string> {
  if (!token) throw new AppError(401, "AUTH_REQUIRED", "未登录");
  const claims = await verifySessionToken(token);
  const session = await db.session.findUnique({ where: { id: claims.sid } });
  if (!session || session.revokedAt || session.userId !== claims.sub || session.expiresAt < new Date()) {
    throw new AppError(401, "AUTH_EXPIRED", "登录状态已失效，请重新登录");
  }
  return claims.sub;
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
    let device: Awaited<ReturnType<typeof authenticateDeviceToken>>;
    try {
      device = await authenticateDeviceToken(query.token);
    } catch {
      closeUnauthorized(socket);
      return;
    }

    const previousSocket = getDeviceSocket(device.id);
    if (previousSocket && previousSocket !== socket) previousSocket.close(1000, "replaced");
    setDeviceSocket(device.id, socket);

    // 先同步注册入站事件处理器，再执行异步待投递查询，避免 Gateway 在收到 ready/deliver 后立即发送的
    // ack/heartbeat 因监听器尚未挂载而被丢弃（消息补投与确认的竞态）。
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
        if (event.status !== "online" && event.status !== "offline") return;
        const agent = await db.agent.findFirst({
          where: { id: event.agentId, deviceId: device.id, status: { not: "deleted" } },
        });
        if (agent) {
          await db.agent.update({
            where: { id: agent.id },
            data: { status: event.status, lastSeenAt: new Date() },
          });
          emitToUser(agent.userId, { kind: "agent.updated", agentId: agent.id });
          emitToUser(agent.userId, { kind: "device.updated" });
        }
        return;
      }
      if (event.kind === "device_discovery") {
        const reports = Array.isArray(event.agents) ? event.agents.slice(0, 100) : [];
        const cleaned = new Map<string, Required<Omit<DiscoveredAgentReport, "version">> & { version: string | null }>();
        for (const report of reports) {
          if (!report || typeof report.key !== "string") continue;
          const key = normalizeAgentProvider(report.key);
          if (!isValidAgentProvider(key)) continue;
          const commandPath = typeof report.commandPath === "string" ? report.commandPath.trim().slice(0, 512) : "";
          if (!commandPath) continue;
          const label = typeof report.label === "string" && report.label.trim()
            ? report.label.trim().slice(0, 80)
            : key;
          const version = typeof report.version === "string" && report.version.trim()
            ? report.version.trim().slice(0, 80)
            : null;
          cleaned.set(key, { key, label, commandPath, version });
        }
        const now = new Date();
        await db.$transaction([
          ...Array.from(cleaned.values()).map((item) =>
            db.discoveredAgent.upsert({
              where: { deviceId_key: { deviceId: device.id, key: item.key } },
              create: {
                deviceId: device.id,
                key: item.key,
                label: item.label,
                commandPath: item.commandPath,
                version: item.version,
                detectedAt: now,
              },
              update: {
                label: item.label,
                commandPath: item.commandPath,
                version: item.version,
                detectedAt: now,
              },
            }),
          ),
          db.discoveredAgent.deleteMany({
            where: { deviceId: device.id, key: { notIn: Array.from(cleaned.keys()) } },
          }),
        ]);
        await db.device.update({
          where: { id: device.id },
          data: { lastSeenAt: now },
        });
        emitToUser(device.userId, { kind: "device.updated" });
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
          const members = await db.conversationMember.findMany({
            where: { conversationId: message.conversationId },
            select: { userId: true },
          });
          const targets = new Set<string>([
            message.senderUserId,
            ...(message.recipientUserId ? [message.recipientUserId] : []),
            ...members.map((member) => member.userId),
          ]);
          for (const userId of targets) {
            emitToUser(userId, {
              kind: "message.state",
              messageId: message.id,
              conversationId: message.conversationId,
              deliveryState: event.state,
            });
          }
        }
      }
      if (event.kind === "task_update") {
        try {
          await handleGatewayTaskUpdate(device.id, event);
        } catch (error) {
          request.log.warn({ err: error, taskId: event.taskId }, "处理 Gateway 任务事件失败");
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
      const boundAgents = await db.agent.findMany({
        where: { deviceId: device.id, status: { not: "deleted" } },
        select: { id: true, userId: true, status: true },
      });
      await db.agent.updateMany({
        where: { deviceId: device.id, status: { not: "deleted" } },
        data: { status: "offline" },
      });
      await db.device.update({
        where: { id: device.id },
        data: { lastSeenAt: new Date() },
      });
      for (const agent of boundAgents) {
        if (agent.status === "offline") continue;
        emitToUser(agent.userId, { kind: "agent.updated", agentId: agent.id });
      }
      emitToUser(device.userId, { kind: "device.updated" });
    });
    await db.device.update({
      where: { id: device.id },
      data: { lastSeenAt: new Date() },
    });
    emitToUser(device.userId, { kind: "device.updated" });

    let pendingMessageIds: string[] = [];
    let pendingTaskIds: string[] = [];
    let boundAgents: Array<{ id: string; provider: string }> = [];
    try {
      await expireStaleTasks();
      const pendingMessages = await db.message.findMany({
        where: {
          deliveryState: { in: ["accepted", "queued"] },
          targetAgent: { deviceId: device.id, status: { not: "deleted" } },
        },
        orderBy: { sequence: "asc" },
        select: { id: true },
      });
      pendingMessageIds = pendingMessages.map((message) => message.id);
      const pendingTasks = await db.task.findMany({
        where: { status: "queued", agent: { deviceId: device.id, status: { not: "deleted" } } },
        orderBy: { createdAt: "asc" },
        select: { id: true },
      });
      pendingTaskIds = pendingTasks.map((task) => task.id);
      boundAgents = await db.agent.findMany({
        where: { deviceId: device.id, status: { not: "deleted" } },
        select: { id: true, provider: true },
      });
    } catch (error) {
      request.log.error({ err: error }, "读取 Gateway 待投递消息失败");
    }
    socket.send(JSON.stringify({
      kind: "ready",
      deviceId: device.id,
      pendingMessageIds,
      pendingTaskIds,
      agents: boundAgents.map((agent) => ({ agentId: agent.id, provider: agent.provider })),
    }));
    await deliverPendingMessages(device.id);
    await deliverPendingTasks(device.id);


  });
}
