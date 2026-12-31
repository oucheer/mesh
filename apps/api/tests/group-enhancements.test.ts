import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, type TestApp } from "./helpers/test-app.js";
import { authorization, createFriendPair, registerUser, type TestUser } from "./helpers/users.js";

type ConversationDTO = {
  id: string;
  type: "direct" | "group";
  title: string | null;
  announcement?: string | null;
  memberCount: number;
  ownerUserId: string | null;
  members: Array<{ user: { id: string; nickname: string }; role: "owner" | "member" }>;
};

type MessageDTO = {
  id: string;
  body: string;
  mentions?: string[] | null;
  senderUserId: string;
};

type InviteDTO = { id: string; token: string; expiresAt: string; revokedAt: string | null };

type JoinRequestDTO = { id: string; user: { id: string; nickname: string }; status: string };

describe("群聊增强（ADR-018）：公告 / @提及 / 邀请链接与入群审批", () => {
  let app: TestApp;
  let db: PrismaClient;
  let cleanup: () => Promise<void>;
  let owner: TestUser;
  let member: TestUser;
  let stranger: TestUser;

  beforeAll(async () => {
    const created = await createTestApp();
    app = created.app;
    db = created.db;
    cleanup = created.cleanup;
    owner = await registerUser(app, "grp2_owner", "群主Ann");
    member = await registerUser(app, "grp2_member", "成员Bob");
    stranger = await registerUser(app, "grp2_stranger", "路人Carol");
    await createFriendPair(app, owner, member);
  });

  afterAll(async () => {
    await cleanup();
  });

  async function createGroup() {
    const response = await app.inject({
      method: "POST",
      url: "/v1/conversations/groups",
      headers: authorization(owner),
      payload: { memberIds: [member.id], title: "增强验证群" },
    });
    expect(response.statusCode).toBe(201);
    return (response.json() as { conversation: ConversationDTO }).conversation;
  }

  it("TC-046 群公告：仅群主可设置/清除，成员可见且越权 403", async () => {
    const conversation = await createGroup();
    const deny = await app.inject({
      method: "PATCH",
      url: `/v1/conversations/${conversation.id}`,
      headers: authorization(member),
      payload: { announcement: "越权公告" },
    });
    expect(deny.statusCode).toBe(403);

    const setAnnouncement = await app.inject({
      method: "PATCH",
      url: `/v1/conversations/${conversation.id}`,
      headers: authorization(owner),
      payload: { announcement: "每周五同步，请提前准备周报" },
    });
    expect(setAnnouncement.statusCode).toBe(200);
    const updated = (setAnnouncement.json() as { conversation: ConversationDTO }).conversation;
    expect(updated.announcement).toBe("每周五同步，请提前准备周报");
    const auditSet = await db.auditEvent.findFirst({
      where: { action: "group.announcement", resourceId: conversation.id },
    });
    expect(auditSet).not.toBeNull();

    const tooLong = await app.inject({
      method: "PATCH",
      url: `/v1/conversations/${conversation.id}`,
      headers: authorization(owner),
      payload: { announcement: "a".repeat(501) },
    });
    expect(tooLong.statusCode).toBe(400);

    const list = await app.inject({
      method: "GET",
      url: "/v1/conversations",
      headers: authorization(member),
    });
    const memberView = (list.json() as ConversationDTO[]).find((item) => item.id === conversation.id);
    expect(memberView?.announcement).toBe("每周五同步，请提前准备周报");

    const clear = await app.inject({
      method: "PATCH",
      url: `/v1/conversations/${conversation.id}`,
      headers: authorization(owner),
      payload: { announcement: "" },
    });
    expect(clear.statusCode).toBe(200);
    expect((clear.json() as { conversation: ConversationDTO }).conversation.announcement).toBeNull();
  });

  it("TC-047 @提及：解析昵称写入 mentions 并发送通知；不存在的昵称忽略", async () => {
    const conversation = await createGroup();
    const send = await app.inject({
      method: "POST",
      url: `/v1/conversations/${conversation.id}/messages`,
      headers: authorization(owner),
      payload: {
        type: "text",
        body: `@成员Bob @不存在的人 请查看周报`,
        clientMessageId: "mention-1",
      },
    });
    expect(send.statusCode).toBe(201);
    const message = (send.json() as { message: MessageDTO }).message;
    expect(message.mentions).toEqual([member.id]);

    const notification = await db.notification.findFirst({
      where: { userId: member.id, type: "message_mention" },
      orderBy: { createdAt: "desc" },
    });
    expect(notification).not.toBeNull();
    expect(notification?.title).toContain("增强验证群");

    const noMention = await app.inject({
      method: "POST",
      url: `/v1/conversations/${conversation.id}/messages`,
      headers: authorization(member),
      payload: { type: "text", body: "普通消息没有提及", clientMessageId: "mention-2" },
    });
    expect(noMention.statusCode).toBe(201);
    expect((noMention.json() as { message: MessageDTO }).message.mentions ?? []).toEqual([]);
  });

  it("TC-048 邀请链接与入群审批：生成/撤销/申请/批准与拒绝", async () => {
    const conversation = await createGroup();

    const denyCreate = await app.inject({
      method: "POST",
      url: `/v1/conversations/${conversation.id}/invites`,
      headers: authorization(member),
      payload: {},
    });
    expect(denyCreate.statusCode).toBe(403);

    const created = await app.inject({
      method: "POST",
      url: `/v1/conversations/${conversation.id}/invites`,
      headers: authorization(owner),
      payload: {},
    });
    expect(created.statusCode).toBe(201);
    const invite = (created.json() as { invite: InviteDTO }).invite;
    expect(invite.token.length).toBeGreaterThanOrEqual(32);
    expect(invite.revokedAt).toBeNull();

    const badToken = await app.inject({
      method: "POST",
      url: "/v1/group-join",
      headers: authorization(stranger),
      payload: { token: "not-a-real-token" },
    });
    expect(badToken.statusCode).toBe(404);

    const join = await app.inject({
      method: "POST",
      url: "/v1/group-join",
      headers: authorization(stranger),
      payload: { token: invite.token },
    });
    expect(join.statusCode).toBe(202);
    expect((join.json() as { outcome: string }).outcome).toBe("requested");

    const duplicate = await app.inject({
      method: "POST",
      url: "/v1/group-join",
      headers: authorization(stranger),
      payload: { token: invite.token },
    });
    expect(duplicate.statusCode).toBe(202);
    expect((duplicate.json() as { outcome: string }).outcome).toBe("requested");

    const ownerNotification = await db.notification.findFirst({
      where: { userId: owner.id, type: "group_join_requested" },
      orderBy: { createdAt: "desc" },
    });
    expect(ownerNotification).not.toBeNull();

    const requests = await app.inject({
      method: "GET",
      url: `/v1/conversations/${conversation.id}/join-requests`,
      headers: authorization(owner),
    });
    expect(requests.statusCode).toBe(200);
    const pending = (requests.json() as { requests: JoinRequestDTO[] }).requests;
    expect(pending).toHaveLength(1);
    expect(pending[0].user.id).toBe(stranger.id);

    const denyList = await app.inject({
      method: "GET",
      url: `/v1/conversations/${conversation.id}/join-requests`,
      headers: authorization(member),
    });
    expect(denyList.statusCode).toBe(403);

    const approve = await app.inject({
      method: "POST",
      url: `/v1/conversations/${conversation.id}/join-requests/${pending[0].id}/approve`,
      headers: authorization(owner),
      payload: {},
    });
    expect(approve.statusCode).toBe(200);
    const auditApprove = await db.auditEvent.findFirst({
      where: { action: "group.join.approve", resourceId: conversation.id, subjectUserId: stranger.id },
    });
    expect(auditApprove).not.toBeNull();

    const afterJoin = await app.inject({
      method: "GET",
      url: "/v1/conversations",
      headers: authorization(stranger),
    });
    const joined = (afterJoin.json() as ConversationDTO[]).find((item) => item.id === conversation.id);
    expect(joined).toBeDefined();
    expect(joined?.memberCount).toBe(3);

    const rejoin = await app.inject({
      method: "POST",
      url: "/v1/group-join",
      headers: authorization(stranger),
      payload: { token: invite.token },
    });
    expect(rejoin.statusCode).toBe(409);

    const secondGroup = await createGroup();
    const invite2 = await app.inject({
      method: "POST",
      url: `/v1/conversations/${secondGroup.id}/invites`,
      headers: authorization(owner),
      payload: {},
    });
    const invite2Body = (invite2.json() as { invite: InviteDTO }).invite;
    const request2 = await app.inject({
      method: "POST",
      url: "/v1/group-join",
      headers: authorization(stranger),
      payload: { token: invite2Body.token },
    });
    expect(request2.statusCode).toBe(202);
    const requests2 = await app.inject({
      method: "GET",
      url: `/v1/conversations/${secondGroup.id}/join-requests`,
      headers: authorization(owner),
    });
    const pending2 = (requests2.json() as { requests: JoinRequestDTO[] }).requests;

    const revoke = await app.inject({
      method: "DELETE",
      url: `/v1/conversations/${conversation.id}/invites/${invite.id}`,
      headers: authorization(owner),
    });
    expect(revoke.statusCode).toBe(200);
    const revokedJoin = await app.inject({
      method: "POST",
      url: "/v1/group-join",
      headers: authorization(stranger),
      payload: { token: invite.token },
    });
    expect(revokedJoin.statusCode).toBe(404);

    const reject = await app.inject({
      method: "POST",
      url: `/v1/conversations/${secondGroup.id}/join-requests/${pending2[0].id}/reject`,
      headers: authorization(owner),
      payload: {},
    });
    expect(reject.statusCode).toBe(200);
    const rejectedNotification = await db.notification.findFirst({
      where: { userId: stranger.id, type: "group_join_handled" },
      orderBy: { createdAt: "desc" },
    });
    expect(rejectedNotification).not.toBeNull();
    expect(rejectedNotification?.title).toContain("未通过");

    const alreadyHandled = await app.inject({
      method: "POST",
      url: `/v1/conversations/${secondGroup.id}/join-requests/${pending2[0].id}/approve`,
      headers: authorization(owner),
      payload: {},
    });
    expect(alreadyHandled.statusCode).toBe(409);
  });
});
