import type { FastifyInstance } from "fastify";
import { ERROR_CODES } from "@mesh/contracts";
import { db } from "../db.js";
import { AppError } from "../errors.js";
import { env, assertDevOnly } from "../env.js";
import { hashPassword, verifyPassword } from "../auth/passwords.js";
import { signSessionToken } from "../auth/tokens.js";
import { loadAuthUser, requireAuth } from "../auth/session.js";
import { recordAudit } from "../services/audit.js";
import { closeUserSockets, emitToUser, getDeviceSocket } from "../services/realtime.js";
import { cancelTask } from "../services/tasks.js";
import { randomUUID } from "node:crypto";

const HANDLE_PATTERN = /^[a-z0-9_]{3,32}$/;

export async function createSession(userId: string) {
  const session = await db.session.create({
    data: { userId, expiresAt: new Date(Date.now() + 12 * 60 * 60 * 1000) },
  });
  const token = await signSessionToken({ sub: userId, sid: session.id });
  return { token, sessionId: session.id };
}

export function publicSelf(user: {
  id: string;
  handle: string;
  nickname: string;
  avatarUrl: string | null;
  bio: string | null;
  profileVisibility: string;
  presenceVisibility: string;
  friendRequestPolicy: string;
  role?: string;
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
    friendRequestPolicy: user.friendRequestPolicy,
    role: user.role === "admin" ? "admin" : "user",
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
      friendRequestPolicy?: string;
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
    if (body.friendRequestPolicy && !["everyone", "mutual", "nobody"].includes(body.friendRequestPolicy)) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "无效的好友申请策略");
    }
    const avatarUrl = body.avatarUrl?.trim() ?? "";
    if (avatarUrl && (avatarUrl.length > 500 || !/^https?:\/\//i.test(avatarUrl))) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "头像地址需为不超过 500 字符的 http(s) 链接");
    }
    const user = await db.user.update({
      where: { id: auth.id },
      data: {
        ...(body.nickname !== undefined ? { nickname: body.nickname.trim() } : {}),
        ...(body.bio !== undefined ? { bio: body.bio.trim() || null } : {}),
        ...(body.avatarUrl !== undefined ? { avatarUrl: avatarUrl || null } : {}),
        ...(body.profileVisibility ? { profileVisibility: body.profileVisibility } : {}),
        ...(body.presenceVisibility ? { presenceVisibility: body.presenceVisibility } : {}),
        ...(body.friendRequestPolicy ? { friendRequestPolicy: body.friendRequestPolicy } : {}),
      },
    });
    return publicSelf(user);
  });

  app.get("/v1/me/sessions", { preHandler: loadAuthUser }, async (request) => {
    const auth = requireAuth(request);
    const sessions = await db.session.findMany({
      where: { userId: auth.id, revokedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: "desc" },
    });
    return sessions.map((session) => ({
      id: session.id,
      createdAt: session.createdAt.toISOString(),
      expiresAt: session.expiresAt.toISOString(),
      current: session.id === auth.sessionId,
    }));
  });

  app.delete("/v1/me/sessions/:sessionId", { preHandler: loadAuthUser }, async (request) => {
    const auth = requireAuth(request);
    const params = request.params as { sessionId?: string };
    const session = await db.session.findUnique({ where: { id: params.sessionId ?? "" } });
    if (!session || session.userId !== auth.id) {
      throw new AppError(404, ERROR_CODES.VALIDATION_ERROR, "会话不存在");
    }
    if (!session.revokedAt) {
      await db.session.update({
        where: { id: session.id },
        data: { revokedAt: new Date() },
      });
      await recordAudit(db, {
        actorUserId: auth.id,
        action: "session.revoke",
        resourceType: "session",
        resourceId: session.id,
      });
    }
    if (session.id === auth.sessionId) {
      closeUserSockets(auth.id);
    }
    return { ok: true };
  });

  app.delete("/v1/me", { preHandler: loadAuthUser }, async (request) => {
    const auth = requireAuth(request);
    const body = request.body as { password?: string };
    const user = await db.user.findUnique({ where: { id: auth.id } });
    if (!user || user.deletedAt) {
      throw new AppError(404, ERROR_CODES.USER_NOT_FOUND, "用户不存在");
    }
    if (!body.password || !verifyPassword(body.password, user.passwordHash)) {
      throw new AppError(401, ERROR_CODES.INVALID_CREDENTIALS, "密码不正确，无法注销账号");
    }
    const activeTasks = await db.task.findMany({
      where: {
        status: { in: ["awaiting_approval", "queued", "processing"] },
        OR: [{ requesterUserId: auth.id }, { ownerUserId: auth.id }],
      },
      select: { id: true },
    });
    for (const task of activeTasks) {
      await cancelTask(task.id, auth.id).catch(() => undefined);
    }
    const devices = await db.device.findMany({
      where: { userId: auth.id, revokedAt: null },
      select: { id: true },
    });
    for (const device of devices) {
      getDeviceSocket(device.id)?.close(1008, "account deleted");
    }
    const deletedHandle = `deleted_${auth.id.replace(/[^a-z0-9]/gi, "").slice(-16).toLowerCase()}`;
    const now = new Date();
    const affectedGroups: Array<{ conversationId: string; memberIds: string[] }> = [];
    await db.$transaction(async (tx) => {
      await tx.session.updateMany({ where: { userId: auth.id, revokedAt: null }, data: { revokedAt: now } });
      await tx.device.updateMany({
        where: { userId: auth.id, revokedAt: null },
        data: { status: "revoked", revokedAt: now },
      });
      await tx.agent.updateMany({
        where: { userId: auth.id },
        data: { status: "deleted", isDefaultReceiver: false, deviceId: null },
      });
      await tx.agentPermission.updateMany({
        where: { OR: [{ granteeUserId: auth.id }, { agent: { userId: auth.id } }] },
        data: { revokedAt: now },
      });
      await tx.friendship.deleteMany({
        where: { OR: [{ userAId: auth.id }, { userBId: auth.id }] },
      });
      await tx.friendRequest.deleteMany({
        where: { OR: [{ senderId: auth.id }, { receiverId: auth.id }] },
      });
      await tx.block.deleteMany({
        where: { OR: [{ blockerId: auth.id }, { blockedId: auth.id }] },
      });
      await tx.friendRemark.deleteMany({
        where: { OR: [{ ownerUserId: auth.id }, { friendUserId: auth.id }] },
      });
      await tx.notification.deleteMany({ where: { userId: auth.id } });
      // 群聊：退出全部未解散群聊；群主注销时自动转让给最早加入的成员，最后一人则解散群聊。
      const groupMemberships = await tx.conversationMember.findMany({
        where: { userId: auth.id, conversation: { type: "group", dissolvedAt: null } },
        include: {
          conversation: { include: { members: { orderBy: { joinedAt: "asc" } } } },
        },
      });
      for (const membership of groupMemberships) {
        const conversationId = membership.conversationId;
        const remaining = membership.conversation.members.filter((member) => member.userId !== auth.id);
        affectedGroups.push({ conversationId, memberIds: remaining.map((member) => member.userId) });
        if (remaining.length === 0) {
          await tx.conversationMember.delete({
            where: { conversationId_userId: { conversationId, userId: auth.id } },
          });
          await tx.conversation.update({
            where: { id: conversationId },
            data: { dissolvedAt: now },
          });
          continue;
        }
        if (membership.role === "owner") {
          const newOwner = remaining[0];
          await tx.conversation.update({
            where: { id: conversationId },
            data: { ownerUserId: newOwner.userId },
          });
          await tx.conversationMember.update({
            where: { conversationId_userId: { conversationId, userId: newOwner.userId } },
            data: { role: "owner" },
          });
        }
        await tx.conversationMember.delete({
          where: { conversationId_userId: { conversationId, userId: auth.id } },
        });
      }
      await tx.authIdentity.deleteMany({ where: { userId: auth.id } });
      await tx.oauthState.deleteMany({ where: { userId: auth.id } });
      await tx.oauthLoginCode.deleteMany({ where: { userId: auth.id } });
      // 保留会话历史供对方查看，但用户身份匿名化；handle 释放不可被再次注册占用。
      await tx.user.update({
        where: { id: auth.id },
        data: {
          handle: deletedHandle,
          nickname: "已删除用户",
          avatarUrl: null,
          bio: null,
          profileVisibility: "nobody",
          presenceVisibility: "nobody",
          status: "deleted",
          deletedAt: now,
          passwordHash: hashPassword(randomUUID()),
        },
      });
    });
    await recordAudit(db, {
      actorUserId: null,
      subjectUserId: auth.id,
      action: "account.delete",
      resourceType: "user",
      resourceId: auth.id,
      detail: `devices=${devices.length}; tasks=${activeTasks.length}`,
    });
    closeUserSockets(auth.id, 1008, "account deleted");
    for (const group of affectedGroups) {
      for (const memberId of group.memberIds) {
        emitToUser(memberId, { kind: "conversation.updated", conversationId: group.conversationId });
      }
    }
    return { ok: true };
  });
}
