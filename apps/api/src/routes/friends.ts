import type { FastifyInstance } from "fastify";
import { ERROR_CODES } from "@mesh/contracts";
import { db } from "../db.js";
import { AppError } from "../errors.js";
import { requireAuth } from "../auth/session.js";
import { recordAudit } from "../services/audit.js";
import { consume } from "../services/rate-limit.js";
import { emitToUser, isUserOnline } from "../services/realtime.js";
import { createNotification } from "../services/notifications.js";
import { cancelActiveTasksByAgent } from "../services/tasks.js";
import { evaluateFriendRequestPolicy, isPresenceVisibleTo } from "../services/privacy.js";

type PresenceVisibility = "everyone" | "friends" | "nobody";

type UserRow = {
  id: string;
  handle: string;
  nickname: string;
  avatarUrl: string | null;
  bio: string | null;
  presenceVisibility: string;
  profileVisibility: string;
};

export function toProfile(user: UserRow, viewerId: string, options: { isFriend?: boolean } = {}) {
  const presenceVisibility = user.presenceVisibility as PresenceVisibility;
  const showPresence = isPresenceVisibleTo(presenceVisibility, {
    isSelf: viewerId === user.id,
    isFriend: options.isFriend ?? false,
  });
  return {
    id: user.id,
    handle: user.handle,
    nickname: user.nickname,
    avatarUrl: user.avatarUrl,
    bio: user.bio,
    presenceVisibility,
    online: showPresence ? isUserOnline(user.id) : undefined,
  };
}

/** 根据查看者与目标用户的真实好友关系解析在线状态可见性；非好友不会通过 friends 范围看到在线状态。 */
export async function toProfileForViewer(user: UserRow, viewerId: string) {
  const isFriend = viewerId === user.id ? true : await areFriends(viewerId, user.id);
  return toProfile(user, viewerId, { isFriend });
}

function sortedPair(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}

export async function areFriends(aId: string, bId: string): Promise<boolean> {
  const [userAId, userBId] = sortedPair(aId, bId);
  const friendship = await db.friendship.findUnique({
    where: { userAId_userBId: { userAId, userBId } },
  });
  return friendship !== null;
}

export async function hasBlockBetween(aId: string, bId: string): Promise<boolean> {
  const count = await db.block.count({
    where: {
      OR: [
        { blockerId: aId, blockedId: bId },
        { blockerId: bId, blockedId: aId },
      ],
    },
  });
  return count > 0;
}

export async function ensureDirectConversation(userAId: string, userBId: string): Promise<string> {
  const [userAIdSorted, userBIdSorted] = sortedPair(userAId, userBId);
  const existing = await db.conversation.findFirst({
    where: {
      type: "direct",
      members: {
        every: { userId: { in: [userAIdSorted, userBIdSorted] } },
      },
    },
    include: { members: true },
  });
  if (existing && existing.members.length === 2) {
    return existing.id;
  }
  const conversation = await db.conversation.create({
    data: {
      type: "direct",
      members: {
        create: [{ userId: userAIdSorted }, { userId: userBIdSorted }],
      },
    },
  });
  return conversation.id;
}

export async function findConversationBetween(userAId: string, userBId: string): Promise<string | null> {
  const [userAIdSorted, userBIdSorted] = sortedPair(userAId, userBId);
  const conversations = await db.conversation.findMany({
    where: { type: "direct", members: { some: { userId: userAIdSorted } } },
    include: { members: true },
  });
  const match = conversations.find(
    (c) => c.members.length === 2 && c.members.some((m) => m.userId === userBIdSorted),
  );
  return match?.id ?? null;
}

export function registerFriendRoutes(app: FastifyInstance): void {
  app.get("/v1/users/lookup", async (request) => {
    requireAuth(request);
    const query = request.query as { handle?: string };
    const handle = (query.handle ?? "").trim().toLowerCase();
    if (!handle) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "请输入要查询的 MESH ID");
    }
    const viewer = requireAuth(request);
    const user = await db.user.findUnique({ where: { handle } });
    const notFound = () => new AppError(404, ERROR_CODES.USER_NOT_FOUND, "未找到该 MESH ID 对应的用户");
    if (!user || user.deletedAt || user.status !== "active") throw notFound();
    if (user.profileVisibility === "nobody") throw notFound();
    if (user.profileVisibility === "friends") {
      const friends = await areFriends(viewer.id, user.id);
      if (!friends) throw notFound();
    }
    const blocked = await hasBlockBetween(viewer.id, user.id);
    if (blocked) throw notFound();
    return toProfileForViewer(user, viewer.id);
  });

  app.post("/v1/friend-requests", async (request, reply) => {
    const sender = requireAuth(request);
    const body = request.body as { handle?: string; userId?: string; note?: string };
    const handle = (body.handle ?? "").trim().toLowerCase();
    let receiver = null;
    if (body.userId) {
      receiver = await db.user.findUnique({ where: { id: body.userId } });
    } else if (handle) {
      receiver = await db.user.findUnique({ where: { handle } });
    }
    if (!receiver || receiver.deletedAt) {
      throw new AppError(404, ERROR_CODES.USER_NOT_FOUND, "未找到该用户");
    }
    if (receiver.id === sender.id) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "不能添加自己为好友");
    }
    if (!consume(`friend-request:${sender.id}`, 10, 60 * 60 * 1000)) {
      throw new AppError(429, ERROR_CODES.RATE_LIMITED, "好友申请发送过于频繁，请稍后再试");
    }
    if (await hasBlockBetween(sender.id, receiver.id)) {
      await recordAudit(db, {
        actorUserId: sender.id,
        subjectUserId: receiver.id,
        action: "friend.request",
        decision: "deny",
        detail: "blocked",
      });
      throw new AppError(403, ERROR_CODES.USER_BLOCKED, "无法向该用户发送好友申请");
    }
    if (await areFriends(sender.id, receiver.id)) {
      const conversationId = await findConversationBetween(sender.id, receiver.id);
      return { status: "already_friends", conversationId };
    }
    const pending = await db.friendRequest.findFirst({
      where: {
        senderId: sender.id,
        receiverId: receiver.id,
        status: "pending",
      },
    });
    if (pending) {
      throw new AppError(409, ERROR_CODES.FRIEND_REQUEST_PENDING, "已发送过好友申请，等待对方处理");
    }
    // 反向待处理申请直接合并为好友
    const reversePending = await db.friendRequest.findFirst({
      where: { senderId: receiver.id, receiverId: sender.id, status: "pending" },
    });
    if (reversePending) {
      await acceptRequest(reversePending.id, receiver.id);
      const conversationId = await findConversationBetween(sender.id, receiver.id);
      return { status: "accepted", conversationId, requestId: reversePending.id };
    }
    const policy = await evaluateFriendRequestPolicy(receiver, sender.id);
    if (!policy.allowed) {
      await recordAudit(db, {
        actorUserId: sender.id,
        subjectUserId: receiver.id,
        action: "friend.request",
        decision: "deny",
        detail: `policy:${policy.reason}`,
      });
      throw new AppError(
        403,
        ERROR_CODES.FRIEND_REQUEST_NOT_ALLOWED,
        policy.reason === "nobody"
          ? "对方已关闭好友申请"
          : "对方仅接受与共同好友相关的用户发送好友申请",
      );
    }
    const friendRequest = await db.friendRequest.create({
      data: {
        senderId: sender.id,
        receiverId: receiver.id,
        note: body.note?.trim() || null,
      },
      include: { sender: true, receiver: true },
    });
    await recordAudit(db, {
      actorUserId: sender.id,
      subjectUserId: receiver.id,
      action: "friend.request",
      resourceType: "friend_request",
      resourceId: friendRequest.id,
    });
    emitToUser(receiver.id, {
      kind: "friend.request.received",
      request: {
        id: friendRequest.id,
        sender: toProfile(friendRequest.sender, receiver.id),
        receiver: toProfile(friendRequest.receiver, sender.id),
        note: friendRequest.note,
        status: "pending",
        createdAt: friendRequest.createdAt.toISOString(),
      },
    });
    const senderProfile = await db.user.findUniqueOrThrow({ where: { id: sender.id } });
    await createNotification({
      userId: receiver.id,
      type: "friend_request",
      title: "新的好友申请",
      body: `${senderProfile.nickname}（${senderProfile.handle}）请求添加你为好友`,
      resourceType: "friend_request",
      resourceId: friendRequest.id,
    });
    reply.code(201);
    return { status: "pending", requestId: friendRequest.id };
  });

  app.get("/v1/friend-requests", async (request) => {
    const viewer = requireAuth(request);
    const query = request.query as { direction?: string };
    const direction = query.direction === "outgoing" ? "outgoing" : "incoming";
    const where = direction === "outgoing" ? { senderId: viewer.id } : { receiverId: viewer.id };
    const requests = await db.friendRequest.findMany({
      where: { ...where, status: "pending" },
      include: { sender: true, receiver: true },
      orderBy: { createdAt: "desc" },
      take: 50,
    });
    return requests.map((r) => ({
      id: r.id,
      sender: toProfile(r.sender, viewer.id),
      receiver: toProfile(r.receiver, viewer.id),
      note: r.note,
      status: "pending" as const,
      createdAt: r.createdAt.toISOString(),
    }));
  });

  app.post("/v1/friend-requests/:id/decision", async (request) => {
    const receiver = requireAuth(request);
    const params = request.params as { id: string };
    const body = request.body as { decision?: string };
    if (body.decision !== "accept" && body.decision !== "reject") {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "decision 必须为 accept 或 reject");
    }
    const friendRequest = await db.friendRequest.findUnique({ where: { id: params.id } });
    if (!friendRequest || friendRequest.receiverId !== receiver.id) {
      throw new AppError(404, ERROR_CODES.USER_NOT_FOUND, "好友申请不存在");
    }
    if (friendRequest.status !== "pending") {
      throw new AppError(409, ERROR_CODES.VALIDATION_ERROR, "该申请已被处理");
    }
    if (await hasBlockBetween(receiver.id, friendRequest.senderId)) {
      throw new AppError(403, ERROR_CODES.USER_BLOCKED, "无法处理来自已拉黑用户的申请");
    }
    if (body.decision === "reject") {
      await db.friendRequest.update({
        where: { id: friendRequest.id },
        data: { status: "rejected", respondedAt: new Date() },
      });
      await recordAudit(db, {
        actorUserId: receiver.id,
        subjectUserId: friendRequest.senderId,
        action: "friend.request.reject",
        resourceType: "friend_request",
        resourceId: friendRequest.id,
      });
      emitToUser(friendRequest.senderId, { kind: "friend.updated" });
      const receiverProfile = await db.user.findUniqueOrThrow({ where: { id: receiver.id } });
      await createNotification({
        userId: friendRequest.senderId,
        type: "friend_rejected",
        title: "好友申请未通过",
        body: `${receiverProfile.nickname} 拒绝了你的好友申请`,
        resourceType: "friend_request",
        resourceId: friendRequest.id,
      });
      return { status: "rejected" };
    }
    const conversationId = await acceptRequest(friendRequest.id, receiver.id);
    return { status: "accepted", conversationId };
  });

  app.delete("/v1/friend-requests/:id", async (request) => {
    const sender = requireAuth(request);
    const params = request.params as { id: string };
    const friendRequest = await db.friendRequest.findUnique({ where: { id: params.id } });
    if (!friendRequest || friendRequest.senderId !== sender.id) {
      throw new AppError(404, ERROR_CODES.USER_NOT_FOUND, "好友申请不存在");
    }
    if (friendRequest.status !== "pending") {
      throw new AppError(409, ERROR_CODES.VALIDATION_ERROR, "仅可撤回待处理申请");
    }
    await db.friendRequest.update({
      where: { id: friendRequest.id },
      data: { status: "withdrawn", respondedAt: new Date() },
    });
    emitToUser(friendRequest.receiverId, { kind: "friend.updated" });
    return { ok: true };
  });

  app.get("/v1/friends", async (request) => {
    const viewer = requireAuth(request);
    const friendships = await db.friendship.findMany({
      where: { OR: [{ userAId: viewer.id }, { userBId: viewer.id }] },
      include: { userA: true, userB: true },
      orderBy: { createdAt: "desc" },
    });
    const remarks = await db.friendRemark.findMany({
      where: { ownerUserId: viewer.id },
      select: { friendUserId: true, remark: true },
    });
    const remarkMap = new Map(remarks.map((item) => [item.friendUserId, item.remark]));
    return Promise.all(
      friendships.map(async (f) => {
        const friend = f.userAId === viewer.id ? f.userB : f.userA;
        const conversationId = await findConversationBetween(viewer.id, friend.id);
        const profile = toProfile(friend, viewer.id, { isFriend: true });
        return {
          user: profile,
          remark: remarkMap.get(friend.id) ?? null,
          presence: profile.online === true ? "online" : "offline",
          conversationId,
        };
      }),
    );
  });

  app.put("/v1/friends/:userId/remark", async (request) => {
    const viewer = requireAuth(request);
    const params = request.params as { userId?: string };
    const body = request.body as { remark?: string };
    const remark = (body.remark ?? "").trim();
    if (remark.length > 40) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "好友备注不能超过 40 个字符");
    }
    if (!(await areFriends(viewer.id, params.userId ?? ""))) {
      throw new AppError(404, ERROR_CODES.USER_NOT_FOUND, "好友关系不存在");
    }
    if (!remark) {
      await db.friendRemark.deleteMany({
        where: { ownerUserId: viewer.id, friendUserId: params.userId ?? "" },
      });
    } else {
      await db.friendRemark.upsert({
        where: {
          ownerUserId_friendUserId: { ownerUserId: viewer.id, friendUserId: params.userId ?? "" },
        },
        create: { ownerUserId: viewer.id, friendUserId: params.userId ?? "", remark },
        update: { remark },
      });
    }
    await recordAudit(db, {
      actorUserId: viewer.id,
      subjectUserId: params.userId ?? null,
      action: "friend.remark.update",
      resourceType: "friend_remark",
      resourceId: params.userId,
    });
    emitToUser(viewer.id, { kind: "friend.updated" });
    return { ok: true, remark: remark || null };
  });

  app.delete("/v1/friends/:userId", async (request) => {
    const viewer = requireAuth(request);
    const params = request.params as { userId: string };
    const [userAId, userBId] = sortedPair(viewer.id, params.userId);
    const friendship = await db.friendship.findUnique({
      where: { userAId_userBId: { userAId, userBId } },
    });
    if (!friendship) {
      throw new AppError(404, ERROR_CODES.USER_NOT_FOUND, "好友关系不存在");
    }
    const affectedPermissions = await db.agentPermission.findMany({
      where: {
        revokedAt: null,
        OR: [
          { agent: { userId: viewer.id }, granteeUserId: params.userId },
          { agent: { userId: params.userId }, granteeUserId: viewer.id },
        ],
      },
      select: { agentId: true, granteeUserId: true },
    });
    await db.$transaction([
      db.friendship.delete({ where: { id: friendship.id } }),
      db.agentPermission.updateMany({
        where: {
          OR: [
            { agent: { userId: viewer.id }, granteeUserId: params.userId },
            { agent: { userId: params.userId }, granteeUserId: viewer.id },
          ],
        },
        data: { revokedAt: new Date() },
      }),
    ]);
    await recordAudit(db, {
      actorUserId: viewer.id,
      subjectUserId: params.userId,
      action: "friend.delete",
      decision: "allow",
      detail: "agent shares revoked",
    });
    emitToUser(params.userId, { kind: "friend.updated" });
    emitToUser(viewer.id, { kind: "friend.updated" });
    for (const permission of affectedPermissions) {
      await cancelActiveTasksByAgent(permission.agentId, "friend_removed", {
        granteeUserId: permission.granteeUserId,
        actorUserId: viewer.id,
      });
    }
    return { ok: true };
  });

  app.post("/v1/blocks/:userId", async (request) => {
    const viewer = requireAuth(request);
    const params = request.params as { userId: string };
    if (params.userId === viewer.id) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "不能拉黑自己");
    }
    const target = await db.user.findUnique({ where: { id: params.userId } });
    if (!target || target.deletedAt) {
      throw new AppError(404, ERROR_CODES.USER_NOT_FOUND, "用户不存在");
    }
    const [userAId, userBId] = sortedPair(viewer.id, params.userId);
    const affectedPermissions = await db.agentPermission.findMany({
      where: {
        revokedAt: null,
        OR: [
          { agent: { userId: viewer.id }, granteeUserId: params.userId },
          { agent: { userId: params.userId }, granteeUserId: viewer.id },
        ],
      },
      select: { agentId: true, granteeUserId: true },
    });
    await db.$transaction(async (tx) => {
      await tx.block.upsert({
        where: { blockerId_blockedId: { blockerId: viewer.id, blockedId: params.userId } },
        create: { blockerId: viewer.id, blockedId: params.userId },
        update: {},
      });
      await tx.friendship.deleteMany({ where: { userAId, userBId } });
      await tx.friendRequest.updateMany({
        where: {
          status: "pending",
          OR: [
            { senderId: viewer.id, receiverId: params.userId },
            { senderId: params.userId, receiverId: viewer.id },
          ],
        },
        data: { status: "rejected", respondedAt: new Date() },
      });
      await tx.agentPermission.updateMany({
        where: {
          OR: [
            { agent: { userId: viewer.id }, granteeUserId: params.userId },
            { agent: { userId: params.userId }, granteeUserId: viewer.id },
          ],
        },
        data: { revokedAt: new Date() },
      });
    });
    await recordAudit(db, {
      actorUserId: viewer.id,
      subjectUserId: params.userId,
      action: "user.block",
      decision: "allow",
    });
    emitToUser(params.userId, { kind: "friend.updated" });
    for (const permission of affectedPermissions) {
      await cancelActiveTasksByAgent(permission.agentId, "user_blocked", {
        granteeUserId: permission.granteeUserId,
        actorUserId: viewer.id,
      });
    }
    return { ok: true };
  });

  app.delete("/v1/blocks/:userId", async (request) => {
    const viewer = requireAuth(request);
    const params = request.params as { userId: string };
    await db.block.deleteMany({ where: { blockerId: viewer.id, blockedId: params.userId } });
    await recordAudit(db, {
      actorUserId: viewer.id,
      subjectUserId: params.userId,
      action: "user.unblock",
      decision: "allow",
    });
    return { ok: true };
  });
}

async function acceptRequest(requestId: string, receiverId: string): Promise<string> {
  const friendRequest = await db.friendRequest.update({
    where: { id: requestId },
    data: { status: "accepted", respondedAt: new Date() },
    include: { sender: true, receiver: true },
  });
  const [userAId, userBId] = sortedPair(friendRequest.senderId, friendRequest.receiverId);
  await db.friendship.upsert({
    where: { userAId_userBId: { userAId, userBId } },
    create: { userAId, userBId },
    update: {},
  });
  const conversationId = await ensureDirectConversation(friendRequest.senderId, friendRequest.receiverId);
  await recordAudit(db, {
    actorUserId: receiverId,
    subjectUserId: friendRequest.senderId,
    action: "friend.accept",
    resourceType: "conversation",
    resourceId: conversationId,
  });
  emitToUser(friendRequest.senderId, { kind: "friend.updated" });
  emitToUser(friendRequest.receiverId, { kind: "friend.updated" });
  await createNotification({
    userId: friendRequest.senderId,
    type: "friend_accepted",
    title: "好友申请已通过",
    body: `${friendRequest.receiver.nickname} 已接受你的好友申请，现在可以开始聊天。`,
    resourceType: "conversation",
    resourceId: conversationId,
  });
  return conversationId;
}
