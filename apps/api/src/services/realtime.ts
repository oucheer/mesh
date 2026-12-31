import type { ClientEvent, GatewayOutboundEvent } from "@mesh/contracts";
import type { WebSocket } from "ws";

/**
 * 进程内实时连接注册表（单实例限制，见 ADR-007）。
 * 只保存引用，不保存消息正文；投递可靠性以数据库队列为准。
 */
const userSockets = new Map<string, Set<WebSocket>>();
const deviceSockets = new Map<string, WebSocket>();

export function addUserSocket(userId: string, socket: WebSocket): void {
  let set = userSockets.get(userId);
  if (!set) {
    set = new Set();
    userSockets.set(userId, set);
  }
  set.add(socket);
}

export function removeUserSocket(userId: string, socket: WebSocket): void {
  userSockets.get(userId)?.delete(socket);
}

export function isUserOnline(userId: string): boolean {
  return (userSockets.get(userId)?.size ?? 0) > 0;
}

export function closeUserSockets(userId: string, code = 1008, reason = "session revoked"): void {
  const sockets = userSockets.get(userId);
  if (!sockets) return;
  for (const socket of sockets) {
    try {
      socket.close(code, reason);
    } catch {
      // 连接可能已关闭。
    }
  }
  userSockets.delete(userId);
}

export function emitToUser(userId: string, event: ClientEvent): void {
  const sockets = userSockets.get(userId);
  if (!sockets) return;
  const payload = JSON.stringify(event);
  for (const socket of sockets) {
    if (socket.readyState === 1) socket.send(payload);
  }
}

export function setDeviceSocket(deviceId: string, socket: WebSocket): void {
  deviceSockets.set(deviceId, socket);
}

export function removeDeviceSocket(deviceId: string, socket: WebSocket): void {
  if (deviceSockets.get(deviceId) === socket) {
    deviceSockets.delete(deviceId);
  }
}

export function isDeviceOnline(deviceId: string): boolean {
  const socket = deviceSockets.get(deviceId);
  return socket !== undefined && socket.readyState === 1;
}

export function getDeviceSocket(deviceId: string): WebSocket | undefined {
  const socket = deviceSockets.get(deviceId);
  if (socket && socket.readyState === 1) return socket;
  return undefined;
}

/** 向已连接的 Gateway 发送服务端事件；设备不在线或发送失败时返回 false。 */
export function sendToDevice(deviceId: string, event: GatewayOutboundEvent): boolean {
  const socket = getDeviceSocket(deviceId);
  if (!socket) return false;
  try {
    socket.send(JSON.stringify(event));
    return true;
  } catch {
    return false;
  }
}
