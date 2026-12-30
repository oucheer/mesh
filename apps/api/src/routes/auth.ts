import type { FastifyInstance } from "fastify";
import { ERROR_CODES } from "@mesh/contracts";
import { db } from "../db.js";
import { AppError } from "../errors.js";
import { env, assertDevOnly } from "../env.js";
import { hashPassword, verifyPassword } from "../auth/passwords.js";
import { signSessionToken } from "../auth/tokens.js";
import { loadAuthUser, requireAuth } from "../auth/session.js";
import { recordAudit } from "../services/audit.js";

const HANDLE_PATTERN = /^[a-z0-9_]{3,32}$/;

async function createSession(userId: string) {
  const session = await db.session.create({
    data: { userId, expiresAt: new Date(Date.now() + 12 * 60 * 60 * 1000) },
  });
  const token = await signSessionToken({ sub: userId, sid: session.id });
  return { token, sessionId: session.id };
}

function publicSelf(user: {
  id: string;
  handle: string;
  nickname: string;
  avatarUrl: string | null;
  bio: string | null;
  profileVisibility: string;
  presenceVisibility: string;
  createdAt: Date;
}) {
  return {
    id: user.id,
    handle: user.handle,
    nickname: user.nickname,
    avatarUrl: user.avatarUrl,
    bio: user.bio,
    profileVisibility: user.profileVisibility,
    presenceVisibility: user.presenceVisibility,
    createdAt: user.createdAt.toISOString(),
  };
}

export function registerAuthRoutes(app: FastifyInstance): void {
  app.post("/v1/auth/register", async (request, reply) => {
    const body = request.body as { handle?: string; nickname?: string; password?: string };
    const handle = (body.handle ?? "").trim().toLowerCase();
    const nickname = (body.nickname ?? "").trim();
    const password = body.password ?? "";
    if (!HANDLE_PATTERN.test(handle)) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "MESH ID 需为 3-32 位小写字母、数字或下划线");
    }
    if (!nickname) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "昵称不能为空");
    }
    if (password.length < 8) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "密码至少 8 位");
    }
    const exists = await db.user.findUnique({ where: { handle } });
    if (exists) {
      throw new AppError(409, ERROR_CODES.HANDLE_TAKEN, "该 MESH ID 已被使用");
    }
    const user = await db.user.create({
      data: { handle, nickname, passwordHash: hashPassword(password) },
    });
    await recordAudit(db, { actorUserId: user.id, action: "user.register", resourceType: "user", resourceId: user.id });
    const session = await createSession(user.id);
    reply.code(201);
    return { token: session.token, user: publicSelf(user) };
  });

  app.post("/v1/auth/login", async (request) => {
    const body = request.body as { handle?: string; password?: string };
    const handle = (body.handle ?? "").trim().toLowerCase();
    const password = body.password ?? "";
    const user = await db.user.findUnique({ where: { handle } });
    if (!user || user.deletedAt || !verifyPassword(password, user.passwordHash)) {
      await recordAudit(db, { action: "user.login", subjectUserId: user?.id ?? null, decision: "deny", detail: "invalid credentials" });
      throw new AppError(401, ERROR_CODES.INVALID_CREDENTIALS, "MESH ID 或密码不正确");
    }
    const session = await createSession(user.id);
    await recordAudit(db, { actorUserId: user.id, action: "user.login", resourceType: "session", resourceId: session.sessionId });
    return { token: session.token, user: publicSelf(user) };
  });

  if (env.isDevelopment) {
    app.post("/v1/auth/dev-login", async (request) => {
      assertDevOnly();
      const body = request.body as { handle?: string; nickname?: string };
      const handle = (body.handle ?? "").trim().toLowerCase();
      if (!HANDLE_PATTERN.test(handle)) {
        throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "MESH ID 需为 3-32 位小写字母、数字或下划线");
      }
      let user = await db.user.findUnique({ where: { handle } });
      if (!user) {
        user = await db.user.create({
          data: { handle, nickname: body.nickname?.trim() || handle, passwordHash: hashPassword(randomUUID()) },
        });
        await recordAudit(db, { actorUserId: user.id, action: "user.register", resourceType: "user", resourceId: user.id, detail: "dev login" });
      }
      const session = await createSession(user.id);
      return { token: session.token, user: publicSelf(user) };
    });
  }

  app.post("/v1/auth/logout", { preHandler: loadAuthUser }, async (request) => {
    const auth = requireAuth(request);
    await db.session.update({
      where: { id: auth.sessionId },
      data: { revokedAt: new Date() },
    });
    await recordAudit(db, { actorUserId: auth.id, action: "user.logout" });
    return { ok: true };
  });

  app.get("/v1/me", { preHandler: loadAuthUser }, async (request) => {
    const auth = requireAuth(request);
    const user = await db.user.findUnique({ where: { id: auth.id } });
    if (!user || user.deletedAt) {
      throw new AppError(404, ERROR_CODES.USER_NOT_FOUND, "用户不存在");
    }
    return publicSelf(user);
  });

  app.patch("/v1/me", { preHandler: loadAuthUser }, async (request) => {
    const auth = requireAuth(request);
    const body = request.body as {
      nickname?: string;
      bio?: string;
      avatarUrl?: string;
      profileVisibility?: string;
      presenceVisibility?: string;
    };
    if (body.nickname !== undefined && !body.nickname.trim()) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "昵称不能为空");
    }
    if (body.profileVisibility && !["everyone", "friends", "nobody"].includes(body.profileVisibility)) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "无效的资料可见范围");
    }
    if (body.presenceVisibility && !["everyone", "friends", "nobody"].includes(body.presenceVisibility)) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "无效的在线状态可见范围");
    }
    const user = await db.user.update({
      where: { id: auth.id },
      data: {
        ...(body.nickname !== undefined ? { nickname: body.nickname.trim() } : {}),
        ...(body.bio !== undefined ? { bio: body.bio.trim() || null } : {}),
        ...(body.avatarUrl !== undefined ? { avatarUrl: body.avatarUrl || null } : {}),
        ...(body.profileVisibility ? { profileVisibility: body.profileVisibility } : {}),
        ...(body.presenceVisibility ? { presenceVisibility: body.presenceVisibility } : {}),
      },
    });
    return publicSelf(user);
  });
}
import { randomUUID } from "node:crypto";
