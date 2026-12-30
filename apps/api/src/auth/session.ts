import type { FastifyRequest } from "fastify";
import { db } from "../db.js";
import { AppError } from "../errors.js";
import { verifySessionToken } from "./tokens.js";

export interface AuthUser {
  id: string;
  sessionId: string;
}

declare module "fastify" {
  interface FastifyRequest {
    authUser?: AuthUser;
  }
}

export async function loadAuthUser(request: FastifyRequest): Promise<AuthUser> {
  const header = request.headers.authorization;
  if (!header?.startsWith("Bearer ")) {
    throw new AppError(401, "AUTH_REQUIRED", "未登录");
  }
  const claims = await verifySessionToken(header.slice(7));
  const session = await db.session.findUnique({ where: { id: claims.sid } });
  if (!session || session.revokedAt || session.userId !== claims.sub || session.expiresAt < new Date()) {
    throw new AppError(401, "AUTH_EXPIRED", "登录状态已失效，请重新登录");
  }
  return { id: claims.sub, sessionId: session.id };
}

export function requireAuth(request: FastifyRequest): AuthUser {
  if (!request.authUser) {
    throw new AppError(401, "AUTH_REQUIRED", "未登录");
  }
  return request.authUser;
}
