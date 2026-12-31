import { db } from "../db.js";
import { AppError } from "../errors.js";
import { ERROR_CODES } from "@mesh/contracts";
import { hashOpaqueToken } from "./opaque.js";

/** 通过设备凭证（Bearer token）认证 Gateway/设备；只接受未撤销且状态为 active 的设备。 */
export async function authenticateDeviceToken(token: string | undefined) {
  if (!token) throw new AppError(401, ERROR_CODES.AUTH_REQUIRED, "设备未认证");
  const device = await db.device.findUnique({ where: { tokenHash: hashOpaqueToken(token) } });
  if (!device || device.revokedAt || device.status !== "active") {
    throw new AppError(401, ERROR_CODES.AUTH_EXPIRED, "设备凭证无效或已撤销");
  }
  return device;
}

export function bearerToken(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() || undefined;
}
