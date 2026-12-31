import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, type TestApp } from "./helpers/test-app.js";
import { authorization, createFriendPair, registerUser, type TestUser } from "./helpers/users.js";
import { addUserSocket, removeUserSocket } from "../src/services/realtime.js";

const fakeSocket = {
  readyState: 1,
  send: () => undefined,
  close: () => undefined,
} as unknown as import("ws").WebSocket;

describe("隐私策略执行与个人数据导出", () => {
  let app: TestApp;
  let db: PrismaClient;
  let cleanup: () => Promise<void>;
  let alice: TestUser;
  let bob: TestUser;
  let carol: TestUser;
  let dave: TestUser;
  let erin: TestUser;
  let frank: TestUser;
  let aliceBobConversationId: string;

  beforeAll(async () => {
    const created = await createTestApp();
    app = created.app;
    db = created.db;
    cleanup = created.cleanup;
    alice = await registerUser(app, "priv_alice");
    bob = await registerUser(app, "priv_bob");
    carol = await registerUser(app, "priv_carol");
    dave = await registerUser(app, "priv_dave");
    erin = await registerUser(app, "priv_erin");
    frank = await registerUser(app, "priv_frank");
    ({ conversationId: aliceBobConversationId } = await createFriendPair(app, alice, bob));
  });

  afterAll(async () => {
    removeUserSocket(bob.id, fakeSocket);
    await cleanup();
  });

  async function patchMe(user: TestUser, payload: Record<string, unknown>) {
    return app.inject({
      method: "PATCH",
      url: "/v1/me",
      headers: authorization(user),
      payload,
    });
  }

  async function lookup(viewer: TestUser, handle: string) {
    return app.inject({
      method: "GET",
      url: `/v1/users/lookup?handle=${handle}`,
      headers: authorization(viewer),
    });
  }

  async function friendRequest(sender: TestUser, handle: string) {
    return app.inject({
      method: "POST",
      url: "/v1/friend-requests",
      headers: authorization(sender),
      payload: { handle },
    });
  }

  it("在线状态可见范围：friends 仅真实好友可见，everyone/nobody 按设置执行", async () => {
    addUserSocket(bob.id, fakeSocket);

    // 默认 presenceVisibility=friends：好友 alice 可见，非好友 carol 不可见
    const asFriend = await lookup(alice, bob.handle);
    expect(asFriend.statusCode).toBe(200);
    expect((asFriend.json() as { online?: boolean }).online).toBe(true);

    const asStranger = await lookup(carol, bob.handle);
    expect(asStranger.statusCode).toBe(200);
    expect((asStranger.json() as { online?: boolean }).online).toBeUndefined();

    // 好友列表与会话列表对好友同样可见
    const friends = await app.inject({ method: "GET", url: "/v1/friends", headers: authorization(alice) });
    const bobEntry = (friends.json() as { user: { id: string }; presence: string }[]).find((item) => item.user.id === bob.id);
    expect(bobEntry?.presence).toBe("online");
    const conversations = await app.inject({ method: "GET", url: "/v1/conversations", headers: authorization(alice) });
    const bobConversation = (conversations.json() as { id: string; peerPresence: string }[]).find(
      (item) => item.id === aliceBobConversationId,
    );
    expect(bobConversation?.peerPresence).toBe("online");

    // everyone：任何登录用户可见
    const toEveryone = await patchMe(bob, { presenceVisibility: "everyone" });
    expect(toEveryone.statusCode).toBe(200);
    const everyoneLookup = await lookup(carol, bob.handle);
    expect((everyoneLookup.json() as { online?: boolean }).online).toBe(true);

    // nobody：好友也不可见，列表显示离线
    const toNobody = await patchMe(bob, { presenceVisibility: "nobody" });
    expect(toNobody.statusCode).toBe(200);
    const hiddenFriend = await lookup(alice, bob.handle);
    expect((hiddenFriend.json() as { online?: boolean }).online).toBeUndefined();
    const friendsHidden = await app.inject({ method: "GET", url: "/v1/friends", headers: authorization(alice) });
    const bobHiddenEntry = (friendsHidden.json() as { user: { id: string }; presence: string }[]).find(
      (item) => item.user.id === bob.id,
    );
    expect(bobHiddenEntry?.presence).toBe("offline");
    const conversationsHidden = await app.inject({ method: "GET", url: "/v1/conversations", headers: authorization(alice) });
    const bobHiddenConversation = (conversationsHidden.json() as { id: string; peerPresence: string }[]).find(
      (item) => item.id === aliceBobConversationId,
    );
    expect(bobHiddenConversation?.peerPresence).toBe("offline");

    // 恢复 friends：好友可见、非好友不可见
    expect((await patchMe(bob, { presenceVisibility: "friends" })).statusCode).toBe(200);
    expect(((await lookup(alice, bob.handle)).json() as { online?: boolean }).online).toBe(true);
    expect(((await lookup(carol, bob.handle)).json() as { online?: boolean }).online).toBeUndefined();
  });

  it("资料可见范围 friends 时非好友搜索返回 404，好友仍可查看", async () => {
    expect((await patchMe(bob, { profileVisibility: "friends" })).statusCode).toBe(200);
    const friendLookup = await lookup(alice, bob.handle);
    expect(friendLookup.statusCode).toBe(200);
    const strangerLookup = await lookup(carol, bob.handle);
    expect(strangerLookup.statusCode).toBe(404);
    expect((strangerLookup.json() as { error_code: string }).error_code).toBe("USER_NOT_FOUND");
    expect((await patchMe(bob, { profileVisibility: "everyone" })).statusCode).toBe(200);
  });

  it("好友申请策略：nobody 拒绝、mutual 需共同好友，默认与反向待处理申请不受影响", async () => {
    // 非法值与非法头像地址被拒绝
    const badPolicy = await patchMe(dave, { friendRequestPolicy: "weird" });
    expect(badPolicy.statusCode).toBe(400);
    expect((badPolicy.json() as { error_code: string }).error_code).toBe("VALIDATION_ERROR");
    const badAvatar = await patchMe(alice, { avatarUrl: "javascript:alert(1)" });
    expect(badAvatar.statusCode).toBe(400);
    const goodAvatar = await patchMe(alice, { avatarUrl: "https://example.com/avatar.png" });
    expect(goodAvatar.statusCode).toBe(200);
    expect((goodAvatar.json() as { avatarUrl: string }).avatarUrl).toBe("https://example.com/avatar.png");

    // 默认 everyone 且响应包含策略字段
    const self = await app.inject({ method: "GET", url: "/v1/me", headers: authorization(dave) });
    expect((self.json() as { friendRequestPolicy: string }).friendRequestPolicy).toBe("everyone");

    // nobody：拒绝新的好友申请并写入拒绝审计
    expect((await patchMe(dave, { friendRequestPolicy: "nobody" })).statusCode).toBe(200);
    const deniedByNobody = await friendRequest(erin, dave.handle);
    expect(deniedByNobody.statusCode).toBe(403);
    expect((deniedByNobody.json() as { error_code: string }).error_code).toBe("FRIEND_REQUEST_NOT_ALLOWED");
    const denyAudit = await db.auditEvent.findFirst({
      where: { actorUserId: erin.id, subjectUserId: dave.id, action: "friend.request", decision: "deny" },
    });
    expect(denyAudit?.detail).toBe("policy:nobody");

    // mutual：无共同好友拒绝
    expect((await patchMe(dave, { friendRequestPolicy: "mutual" })).statusCode).toBe(200);
    const deniedByMutual = await friendRequest(erin, dave.handle);
    expect(deniedByMutual.statusCode).toBe(403);
    expect((deniedByMutual.json() as { error_code: string }).error_code).toBe("FRIEND_REQUEST_NOT_ALLOWED");

    // 建立共同好友 alice 后允许
    await createFriendPair(app, dave, alice);
    await createFriendPair(app, erin, alice);
    const allowedByMutual = await friendRequest(erin, dave.handle);
    expect(allowedByMutual.statusCode).toBe(201);
    expect((allowedByMutual.json() as { status: string }).status).toBe("pending");

    // 对方已发起过待处理申请时，即使当前策略为 nobody 也允许合并接受
    expect((await patchMe(erin, { friendRequestPolicy: "nobody" })).statusCode).toBe(200);
    const reversePending = await friendRequest(dave, erin.handle);
    expect(reversePending.statusCode).toBe(200);
    expect((reversePending.json() as { status: string }).status).toBe("accepted");
    expect((reversePending.json() as { conversationId?: string }).conversationId).toBeTruthy();

    // 共同好友之外的陌生人仍被 mutual 拒绝
    const strangerDenied = await friendRequest(frank, dave.handle);
    expect(strangerDenied.statusCode).toBe(403);
    expect((strangerDenied.json() as { error_code: string }).error_code).toBe("FRIEND_REQUEST_NOT_ALLOWED");
  });

  it("个人数据导出：包含本人数据、排除敏感字段与他人私有内容，并记录审计", async () => {
    // 准备一条 alice 会话内消息与一条与 alice 无关的 carol-frank 私有消息
    const send = await app.inject({
      method: "POST",
      url: `/v1/conversations/${aliceBobConversationId}/messages`,
      headers: authorization(bob),
      payload: { body: "hello export secret", clientMessageId: "export-msg-1" },
    });
    expect(send.statusCode).toBe(201);
    const { conversationId: carolFrankConversationId } = await createFriendPair(app, carol, frank);
    const privateSend = await app.inject({
      method: "POST",
      url: `/v1/conversations/${carolFrankConversationId}/messages`,
      headers: authorization(carol),
      payload: { body: "carol frank private", clientMessageId: "export-msg-2" },
    });
    expect(privateSend.statusCode).toBe(201);

    const unauthenticated = await app.inject({ method: "GET", url: "/v1/me/export" });
    expect(unauthenticated.statusCode).toBe(401);

    const userRow = await db.user.findUniqueOrThrow({ where: { id: alice.id } });
    const response = await app.inject({
      method: "GET",
      url: "/v1/me/export",
      headers: authorization(alice),
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-disposition"]).toContain('attachment; filename="mesh-export-priv_alice-');
    expect(response.headers["cache-control"]).toBe("no-store");

    const text = response.body;
    // 敏感凭证与内部存储字段不出现
    expect(text).not.toContain(userRow.passwordHash);
    expect(text).not.toContain("passwordHash");
    expect(text).not.toContain("tokenHash");
    expect(text).not.toContain("storageKey");
    expect(text).not.toContain("carol frank private");

    const payload = response.json() as {
      formatVersion: number;
      account: { handle: string; friendRequestPolicy: string };
      friends: { handle: string }[];
      conversations: { id: string; members: { handle: string }[]; messages: { body: string }[] }[];
      notifications: { type: string }[];
      auditEvents: { action: string; role: string }[];
    };
    expect(payload.formatVersion).toBe(1);
    expect(payload.account.handle).toBe(alice.handle);
    expect(payload.account.friendRequestPolicy).toBe("everyone");
    expect(payload.friends.map((friend) => friend.handle)).toContain(bob.handle);

    const aliceBob = payload.conversations.find((conversation) => conversation.id === aliceBobConversationId);
    expect(aliceBob?.members.map((member) => member.handle)).toEqual(
      expect.arrayContaining([alice.handle, bob.handle]),
    );
    expect(aliceBob?.messages.some((message) => message.body === "hello export secret")).toBe(true);
    expect(payload.conversations.some((conversation) => conversation.id === carolFrankConversationId)).toBe(false);
    expect(payload.notifications.some((notification) => notification.type === "friend_accepted")).toBe(true);
    expect(payload.auditEvents.some((event) => event.action === "friend.accept")).toBe(true);

    const audit = await app.inject({
      method: "GET",
      url: "/v1/audit-events?action=user.data_export",
      headers: authorization(alice),
    });
    expect(audit.statusCode).toBe(200);
    expect((audit.json() as { items: { action: string }[] }).items.some((item) => item.action === "user.data_export")).toBe(true);
  });
});
