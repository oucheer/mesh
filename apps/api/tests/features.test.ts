import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, type TestApp } from "./helpers/test-app.js";
import { authorization, createFriendPair, registerUser, type TestUser } from "./helpers/users.js";

describe("通知、好友备注、消息搜索/撤回、会话与账号注销", () => {
  let app: TestApp;
  let db: PrismaClient;
  let cleanup: () => Promise<void>;
  let alice: TestUser;
  let bob: TestUser;
  let carol: TestUser;
  let conversationId: string;

  beforeAll(async () => {
    const created = await createTestApp();
    app = created.app;
    db = created.db;
    cleanup = created.cleanup;
    alice = await registerUser(app, "feat_alice");
    bob = await registerUser(app, "feat_bob");
    carol = await registerUser(app, "feat_carol");
    ({ conversationId } = await createFriendPair(app, alice, bob));
  });

  afterAll(async () => {
    await cleanup();
  });

  async function sendText(user: TestUser, body: string, clientMessageId: string) {
    return app.inject({
      method: "POST",
      url: `/v1/conversations/${conversationId}/messages`,
      headers: authorization(user),
      payload: { body, clientMessageId },
    });
  }

  it("站内通知：好友申请/接受产生通知，只能操作自己的通知", async () => {
    const request = await app.inject({
      method: "POST",
      url: "/v1/friend-requests",
      headers: authorization(alice),
      payload: { handle: carol.handle },
    });
    expect(request.statusCode).toBe(201);

    const carolNotifs = await app.inject({
      method: "GET",
      url: "/v1/notifications",
      headers: authorization(carol),
    });
    expect(carolNotifs.statusCode).toBe(200);
    const carolData = carolNotifs.json() as {
      items: { id: string; type: string; readAt: string | null }[];
      unreadCount: number;
    };
    expect(carolData.unreadCount).toBeGreaterThanOrEqual(1);
    const friendNotice = carolData.items.find((item) => item.type === "friend_request");
    expect(friendNotice).toBeTruthy();

    // 他人不能标记/读取我的通知
    const idor = await app.inject({
      method: "POST",
      url: `/v1/notifications/${friendNotice!.id}/read`,
      headers: authorization(alice),
    });
    expect(idor.statusCode).toBe(404);
    expect(idor.json()).toMatchObject({ error_code: "NOTIFICATION_NOT_FOUND" });

    const read = await app.inject({
      method: "POST",
      url: `/v1/notifications/${friendNotice!.id}/read`,
      headers: authorization(carol),
    });
    expect(read.statusCode).toBe(200);
    const afterRead = await app.inject({
      method: "GET",
      url: "/v1/notifications",
      headers: authorization(carol),
    });
    const readItem = (afterRead.json() as { items: { id: string; readAt: string | null }[] }).items.find(
      (item) => item.id === friendNotice!.id,
    );
    expect(readItem?.readAt).toBeTruthy();

    // 接受好友申请后申请方收到通知
    const accept = await app.inject({
      method: "POST",
      url: `/v1/friend-requests/${(request.json() as { requestId: string }).requestId}/decision`,
      headers: authorization(carol),
      payload: { decision: "accept" },
    });
    expect(accept.statusCode).toBe(200);
    const aliceNotifs = await app.inject({
      method: "GET",
      url: "/v1/notifications?unreadOnly=true",
      headers: authorization(alice),
    });
    expect((aliceNotifs.json() as { items: { type: string }[] }).items.map((item) => item.type)).toContain("friend_accepted");

    const readAll = await app.inject({
      method: "POST",
      url: "/v1/notifications/read-all",
      headers: authorization(alice),
    });
    expect(readAll.statusCode).toBe(200);
    const unreadAfter = await app.inject({
      method: "GET",
      url: "/v1/notifications",
      headers: authorization(alice),
    });
    expect((unreadAfter.json() as { unreadCount: number }).unreadCount).toBe(0);
  });

  it("好友备注：仅好友可设置，会话列表返回 peerRemark", async () => {
    const set = await app.inject({
      method: "PUT",
      url: `/v1/friends/${bob.id}/remark`,
      headers: authorization(alice),
      payload: { remark: "老鲍" },
    });
    expect(set.statusCode).toBe(200);
    expect(set.json()).toMatchObject({ ok: true, remark: "老鲍" });

    const friends = await app.inject({
      method: "GET",
      url: "/v1/friends",
      headers: authorization(alice),
    });
    expect((friends.json() as { user: { id: string }; remark: string | null }[])).toEqual(
      expect.arrayContaining([expect.objectContaining({ remark: "老鲍", user: expect.objectContaining({ id: bob.id }) })]),
    );

    const conversations = await app.inject({
      method: "GET",
      url: "/v1/conversations",
      headers: authorization(alice),
    });
    expect((conversations.json() as { id: string; peerRemark: string | null }[])).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: conversationId, peerRemark: "老鲍" })]),
    );

    // bob 看不到 alice 给他设置的备注（备注是单方私有数据）
    const bobFriends = await app.inject({
      method: "GET",
      url: "/v1/friends",
      headers: authorization(bob),
    });
    expect((bobFriends.json() as { remark: string | null }[]).every((item) => item.remark === null)).toBe(true);

    const tooLong = await app.inject({
      method: "PUT",
      url: `/v1/friends/${bob.id}/remark`,
      headers: authorization(alice),
      payload: { remark: "x".repeat(41) },
    });
    expect(tooLong.statusCode).toBe(400);

    // 非好友不可设置
    const nonFriend = await app.inject({
      method: "PUT",
      url: `/v1/friends/${bob.id}/remark`,
      headers: authorization(await registerUser(app, "feat_stranger")),
      payload: { remark: "陌生人" },
    });
    expect(nonFriend.statusCode).toBe(404);
  });

  it("消息搜索仅限本人会话；撤回时间窗与权限校验", async () => {
    const sent = await sendText(alice, "查找关键字 zebra-42", "search-msg-1");
    expect(sent.statusCode).toBe(201);
    const messageId = (sent.json() as { message: { id: string } }).message.id;

    const bobSearch = await app.inject({
      method: "GET",
      url: "/v1/messages/search?q=zebra-42",
      headers: authorization(bob),
    });
    expect(bobSearch.statusCode).toBe(200);
    expect((bobSearch.json() as { id: string; conversationId: string }[])).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: messageId, conversationId })]),
    );

    const carolSearch = await app.inject({
      method: "GET",
      url: "/v1/messages/search?q=zebra-42",
      headers: authorization(carol),
    });
    expect(carolSearch.statusCode).toBe(200);
    expect(carolSearch.json()).toEqual([]);

    // 接收方不能撤回发送方的消息
    const bobRecall = await app.inject({
      method: "POST",
      url: `/v1/messages/${messageId}/recall`,
      headers: authorization(bob),
    });
    expect(bobRecall.statusCode).toBe(403);
    expect(bobRecall.json()).toMatchObject({ error_code: "PERMISSION_DENIED" });

    // 非会话成员不能撤回或得知消息存在
    const carolRecall = await app.inject({
      method: "POST",
      url: `/v1/messages/${messageId}/recall`,
      headers: authorization(carol),
    });
    expect(carolRecall.statusCode).toBe(404);

    const recalled = await app.inject({
      method: "POST",
      url: `/v1/messages/${messageId}/recall`,
      headers: authorization(alice),
    });
    expect(recalled.statusCode).toBe(200);
    const recalledMessage = (recalled.json() as { message: { body: string; recalledAt: string | null }; alreadyRecalled: boolean });
    expect(recalledMessage.message.body).toBe("消息已撤回");
    expect(recalledMessage.message.recalledAt).toBeTruthy();
    expect(recalledMessage.alreadyRecalled).toBe(false);

    // 已撤回消息不再出现在搜索结果中
    const afterRecallSearch = await app.inject({
      method: "GET",
      url: "/v1/messages/search?q=zebra-42",
      headers: authorization(bob),
    });
    expect(afterRecallSearch.json()).toEqual([]);

    // 超过 2 分钟时间窗不可撤回
    const old = await sendText(alice, "旧消息需要撤回", "search-msg-old");
    const oldId = (old.json() as { message: { id: string } }).message.id;
    await db.message.update({
      where: { id: oldId },
      data: { createdAt: new Date(Date.now() - 3 * 60 * 1000) },
    });
    const expiredRecall = await app.inject({
      method: "POST",
      url: `/v1/messages/${oldId}/recall`,
      headers: authorization(alice),
    });
    expect(expiredRecall.statusCode).toBe(409);
    expect(expiredRecall.json()).toMatchObject({ error_code: "MESSAGE_EXPIRED" });

    // 非文本消息（任务类型等）不可撤回
    const agentLike = await db.message.create({
      data: {
        conversationId,
        sequence: 999,
        senderUserId: alice.id,
        recipientUserId: bob.id,
        type: "system_event",
        body: "系统事件",
        deliveryState: "accepted",
      },
    });
    const notAllowed = await app.inject({
      method: "POST",
      url: `/v1/messages/${agentLike.id}/recall`,
      headers: authorization(alice),
    });
    expect(notAllowed.statusCode).toBe(400);
  });

  it("登录会话列表与撤销：撤销其他会话不影响当前会话", async () => {
    const second = await registerUser(app, "feat_sessions");
    const login = await app.inject({
      method: "POST",
      url: "/v1/auth/login",
      payload: { handle: second.handle, password: "password123" },
    });
    expect(login.statusCode).toBe(200);
    const secondToken = (login.json() as { token: string }).token;

    const sessions = await app.inject({
      method: "GET",
      url: "/v1/me/sessions",
      headers: authorization(second),
    });
    expect(sessions.statusCode).toBe(200);
    const list = sessions.json() as { id: string; current: boolean }[];
    expect(list.length).toBe(2);
    expect(list.filter((item) => item.current).length).toBe(1);
    const other = list.find((item) => !item.current)!;

    const revoke = await app.inject({
      method: "DELETE",
      url: `/v1/me/sessions/${other.id}`,
      headers: authorization(second),
    });
    expect(revoke.statusCode).toBe(200);

    const revokedMe = await app.inject({
      method: "GET",
      url: "/v1/me",
      headers: { authorization: `Bearer ${secondToken}` },
    });
    expect(revokedMe.statusCode).toBe(401);

    const currentMe = await app.inject({
      method: "GET",
      url: "/v1/me",
      headers: authorization(second),
    });
    expect(currentMe.statusCode).toBe(200);

    // 不能撤销不属于自己的会话
    const idor = await app.inject({
      method: "DELETE",
      url: `/v1/me/sessions/${other.id}`,
      headers: authorization(alice),
    });
    expect(idor.statusCode).toBe(404);
  });

  it("通知偏好：关闭类别或静音类型后不再写入站内通知，非法值被拒绝", async () => {
    const receiver = await registerUser(app, "pref_receiver");
    const senderA = await registerUser(app, "pref_sender_a");
    const senderB = await registerUser(app, "pref_sender_b");
    const senderC = await registerUser(app, "pref_sender_c");

    const defaults = await app.inject({
      method: "GET",
      url: "/v1/me/notification-preferences",
      headers: authorization(receiver),
    });
    expect(defaults.statusCode).toBe(200);
    expect(defaults.json()).toMatchObject({
      socialEnabled: true,
      tasksEnabled: true,
      mutedTypes: [],
      channels: { inApp: true, desktop: false, email: false, push: false },
    });

    const disabled = await app.inject({
      method: "PUT",
      url: "/v1/me/notification-preferences",
      headers: authorization(receiver),
      payload: { socialEnabled: false, tasksEnabled: true, mutedTypes: [] },
    });
    expect(disabled.statusCode).toBe(200);
    expect(disabled.json()).toMatchObject({ socialEnabled: false, tasksEnabled: true });

    const requestA = await app.inject({
      method: "POST",
      url: "/v1/friend-requests",
      headers: authorization(senderA),
      payload: { handle: receiver.handle },
    });
    expect(requestA.statusCode).toBe(201);
    const suppressed = await db.notification.count({
      where: { userId: receiver.id, type: "friend_request" },
    });
    expect(suppressed).toBe(0);

    // 重新开启社交通知，但静音 friend_request 类型
    const muted = await app.inject({
      method: "PUT",
      url: "/v1/me/notification-preferences",
      headers: authorization(receiver),
      payload: { socialEnabled: true, mutedTypes: ["friend_request"] },
    });
    expect(muted.statusCode).toBe(200);
    expect(muted.json()).toMatchObject({ socialEnabled: true, mutedTypes: ["friend_request"] });
    const requestB = await app.inject({
      method: "POST",
      url: "/v1/friend-requests",
      headers: authorization(senderB),
      payload: { handle: receiver.handle },
    });
    expect(requestB.statusCode).toBe(201);
    expect(await db.notification.count({ where: { userId: receiver.id, type: "friend_request" } })).toBe(0);

    // 取消静音后恢复通知
    const unmuted = await app.inject({
      method: "PUT",
      url: "/v1/me/notification-preferences",
      headers: authorization(receiver),
      payload: { mutedTypes: [] },
    });
    expect(unmuted.statusCode).toBe(200);
    const requestC = await app.inject({
      method: "POST",
      url: "/v1/friend-requests",
      headers: authorization(senderC),
      payload: { handle: receiver.handle },
    });
    expect(requestC.statusCode).toBe(201);
    expect(await db.notification.count({ where: { userId: receiver.id, type: "friend_request" } })).toBe(1);

    const invalid = await app.inject({
      method: "PUT",
      url: "/v1/me/notification-preferences",
      headers: authorization(receiver),
      payload: { mutedTypes: ["not-a-real-type"] },
    });
    expect(invalid.statusCode).toBe(400);
    const invalidType = await app.inject({
      method: "PUT",
      url: "/v1/me/notification-preferences",
      headers: authorization(receiver),
      payload: { tasksEnabled: "yes" },
    });
    expect(invalidType.statusCode).toBe(400);
  });

  it("安全日志：仅返回本人相关事件，支持筛选、游标分页与 CSV 导出", async () => {
    const sender = await registerUser(app, "audit_sender");
    const receiver = await registerUser(app, "audit_receiver");
    const outsider = await registerUser(app, "audit_outsider");
    const request = await app.inject({
      method: "POST",
      url: "/v1/friend-requests",
      headers: authorization(sender),
      payload: { handle: receiver.handle, note: "=cmd|' /C calc'!A0" },
    });
    expect(request.statusCode).toBe(201);

    const senderList = await app.inject({
      method: "GET",
      url: "/v1/audit-events?action=friend.request&limit=1",
      headers: authorization(sender),
    });
    expect(senderList.statusCode).toBe(200);
    const senderData = senderList.json() as {
      items: { id: string; action: string; role: string }[];
      nextBefore: string | null;
    };
    expect(senderData.items.length).toBe(1);
    expect(senderData.items[0]).toMatchObject({ action: "friend.request", role: "actor" });

    // 接收方以 subject 角色看到影响自己的事件
    const receiverList = await app.inject({
      method: "GET",
      url: "/v1/audit-events?action=friend.request",
      headers: authorization(receiver),
    });
    expect(receiverList.statusCode).toBe(200);
    expect((receiverList.json() as { items: { action: string; role: string }[] }).items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: "friend.request", role: "subject" }),
      ]),
    );

    // 无关用户看不到他人的事件
    const outsiderList = await app.inject({
      method: "GET",
      url: "/v1/audit-events?action=friend.request",
      headers: authorization(outsider),
    });
    expect(outsiderList.statusCode).toBe(200);
    expect((outsiderList.json() as { items: unknown[] }).items).toEqual([]);

    const invalidCursor = await app.inject({
      method: "GET",
      url: "/v1/audit-events?before=not-a-cursor",
      headers: authorization(sender),
    });
    expect(invalidCursor.statusCode).toBe(400);

    const exported = await app.inject({
      method: "GET",
      url: "/v1/audit-events/export?format=csv&action=friend.request",
      headers: authorization(sender),
    });
    expect(exported.statusCode).toBe(200);
    expect(exported.headers["content-type"]).toContain("text/csv");
    expect(exported.headers["content-disposition"]).toContain("mesh-audit-events.csv");
    expect(exported.body).toContain("created_at,role,action,resource_type,resource_id,decision,detail");
    expect(exported.body).toContain("friend.request");
    expect(exported.body).toContain("actor");

    // 未登录不可访问
    const anonymous = await app.inject({ method: "GET", url: "/v1/audit-events" });
    expect(anonymous.statusCode).toBe(401);
  });

  it("TC-017：注销账号需密码确认，注销后凭证/设备失效且数据匿名化", async () => {
    const victim = await registerUser(app, "feat_victim");
    const friend = await registerUser(app, "feat_friend");
    await createFriendPair(app, victim, friend);

    const pairing = await app.inject({
      method: "POST",
      url: "/v1/devices/pairings",
      headers: authorization(victim),
      payload: { deviceName: "待注销设备", platform: "test" },
    });
    const { pairingCode } = pairing.json() as { pairingCode: string };
    const paired = await app.inject({
      method: "POST",
      url: "/v1/devices/pairings/complete",
      payload: { code: pairingCode, deviceName: "待注销设备", platform: "test" },
    });
    expect(paired.statusCode).toBe(201);

    const wrong = await app.inject({
      method: "DELETE",
      url: "/v1/me",
      headers: authorization(victim),
      payload: { password: "wrong-password" },
    });
    expect(wrong.statusCode).toBe(401);

    const deleted = await app.inject({
      method: "DELETE",
      url: "/v1/me",
      headers: authorization(victim),
      payload: { password: "password123" },
    });
    expect(deleted.statusCode).toBe(200);

    const me = await app.inject({
      method: "GET",
      url: "/v1/me",
      headers: authorization(victim),
    });
    expect(me.statusCode).toBe(401);

    const row = await db.user.findUniqueOrThrow({ where: { id: victim.id } });
    expect(row.deletedAt).toBeTruthy();
    expect(row.nickname).toBe("已删除用户");
    expect(row.handle.startsWith("deleted_")).toBe(true);

    // 旧凭证不可再登录或占用原 MESH ID
    const login = await app.inject({
      method: "POST",
      url: "/v1/auth/login",
      payload: { handle: victim.handle, password: "password123" },
    });
    expect(login.statusCode).toBe(401);
    const lookup = await app.inject({
      method: "GET",
      url: `/v1/users/lookup?handle=${victim.handle}`,
      headers: authorization(friend),
    });
    expect(lookup.statusCode).toBe(404);

    // 好友关系解除
    const friendList = await app.inject({
      method: "GET",
      url: "/v1/friends",
      headers: authorization(friend),
    });
    expect(friendList.json()).toEqual([]);

    // 设备被撤销
    const devices = await db.device.findMany({ where: { userId: victim.id } });
    expect(devices.length).toBe(1);
    expect(devices[0]!.status).toBe("revoked");
    expect(devices[0]!.revokedAt).toBeTruthy();

    const audit = await db.auditEvent.findFirst({ where: { action: "account.delete", subjectUserId: victim.id } });
    expect(audit).toBeTruthy();
  });
});
