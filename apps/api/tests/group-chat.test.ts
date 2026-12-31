import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, type TestApp } from "./helpers/test-app.js";
import { authorization, createFriendPair, registerUser, type TestUser } from "./helpers/users.js";

type ConversationDTO = {
  id: string;
  type: "direct" | "group";
  title: string | null;
  peer: { id: string; nickname: string } | null;
  peerRemark?: string | null;
  lastMessagePreview: string | null;
  lastMessageSenderId: string | null;
  unreadCount: number;
  memberCount: number;
  ownerUserId: string | null;
  members: Array<{ user: { id: string; handle: string; nickname: string }; role: "owner" | "member"; joinedAt: string }>;
};

type MessageDTO = {
  id: string;
  conversationId: string;
  sequence: number;
  senderUserId: string;
  senderNickname?: string | null;
  recipientUserId: string | null;
  targetAgentId: string | null;
  targetAgentName?: string | null;
  type: string;
  body: string;
  deliveryState: string;
  recalledAt?: string | null;
};

describe("群聊（Phase 3）", () => {
  let app: TestApp;
  let db: PrismaClient;
  let cleanup: () => Promise<void>;
  let alice: TestUser;
  let bob: TestUser;
  let carol: TestUser;
  let dave: TestUser;

  beforeAll(async () => {
    const created = await createTestApp();
    app = created.app;
    db = created.db;
    cleanup = created.cleanup;
    alice = await registerUser(app, "grp_alice", "Alice");
    bob = await registerUser(app, "grp_bob", "Bob");
    carol = await registerUser(app, "grp_carol", "Carol");
    dave = await registerUser(app, "grp_dave", "Dave");
    await createFriendPair(app, alice, bob);
    await createFriendPair(app, alice, carol);
    await createFriendPair(app, bob, carol);
  });

  afterAll(async () => {
    await cleanup();
  });

  async function createGroup(owner: TestUser, memberIds: string[], title?: string) {
    return app.inject({
      method: "POST",
      url: "/v1/conversations/groups",
      headers: authorization(owner),
      payload: { memberIds, ...(title === undefined ? {} : { title }) },
    });
  }

  async function listConversations(user: TestUser): Promise<ConversationDTO[]> {
    const response = await app.inject({
      method: "GET",
      url: "/v1/conversations",
      headers: authorization(user),
    });
    expect(response.statusCode).toBe(200);
    return response.json() as ConversationDTO[];
  }

  async function sendMessage(user: TestUser, conversationId: string, body: string, extra: Record<string, unknown> = {}) {
    return app.inject({
      method: "POST",
      url: `/v1/conversations/${conversationId}/messages`,
      headers: authorization(user),
      payload: { type: "text", body, clientMessageId: crypto.randomUUID(), ...extra },
    });
  }

  async function listMessages(user: TestUser, conversationId: string): Promise<MessageDTO[]> {
    const response = await app.inject({
      method: "GET",
      url: `/v1/conversations/${conversationId}/messages?limit=100`,
      headers: authorization(user),
    });
    expect(response.statusCode).toBe(200);
    return (response.json() as { messages: MessageDTO[] }).messages;
  }

  it("创建群聊：仅可邀请好友、校验参数、生成默认标题、发送邀请通知与个人导出包含群聊", async () => {
    const nonFriend = await createGroup(alice, [dave.id]);
    expect(nonFriend.statusCode).toBe(403);
    expect((nonFriend.json() as { error_code: string }).error_code).toBe("FRIEND_REQUIRED");

    const withSelf = await createGroup(alice, [bob.id, alice.id]);
    expect(withSelf.statusCode).toBe(400);
    expect((withSelf.json() as { error_code: string }).error_code).toBe("VALIDATION_ERROR");

    const empty = await createGroup(alice, []);
    expect(empty.statusCode).toBe(400);

    const duplicate = await createGroup(alice, [bob.id, bob.id]);
    expect(duplicate.statusCode).toBe(400);

    const longTitle = await createGroup(alice, [bob.id], "x".repeat(51));
    expect(longTitle.statusCode).toBe(400);

    const created = await createGroup(alice, [bob.id, carol.id]);
    expect(created.statusCode).toBe(201);
    const conversation = (created.json() as { conversation: ConversationDTO }).conversation;
    expect(conversation.type).toBe("group");
    expect(conversation.title).toBe("Bob、Carol");
    expect(conversation.ownerUserId).toBe(alice.id);
    expect(conversation.memberCount).toBe(3);
    expect(conversation.peer).toBeNull();
    expect(conversation.members.find((m) => m.user.id === alice.id)?.role).toBe("owner");
    expect(conversation.members.filter((m) => m.role === "member")).toHaveLength(2);

    const bobList = await listConversations(bob);
    const bobView = bobList.find((item) => item.id === conversation.id);
    expect(bobView?.type).toBe("group");
    expect(bobView?.title).toBe("Bob、Carol");
    expect(bobView?.ownerUserId).toBe(alice.id);

    const notifications = await app.inject({
      method: "GET",
      url: "/v1/notifications?limit=20",
      headers: authorization(carol),
    });
    const items = (notifications.json() as { items: Array<{ type: string; resourceId: string | null }> }).items;
    expect(items.some((item) => item.type === "group_invited" && item.resourceId === conversation.id)).toBe(true);

    const audits = await db.auditEvent.findMany({ where: { action: "group.create", resourceId: conversation.id } });
    expect(audits).toHaveLength(1);

    const exported = await app.inject({
      method: "GET",
      url: "/v1/me/export",
      headers: authorization(bob),
    });
    expect(exported.statusCode).toBe(200);
    const payload = exported.json() as { conversations: Array<{ id: string; type: string; title: string | null }> };
    const exportedGroup = payload.conversations.find((item) => item.id === conversation.id);
    expect(exportedGroup?.type).toBe("group");
    expect(exportedGroup?.title).toBe("Bob、Carol");
  });

  it("群消息广播、未读与已读、非成员隔离", async () => {
    const created = await createGroup(alice, [bob.id, carol.id], "项目讨论组");
    const conversationId = (created.json() as { conversation: ConversationDTO }).conversation.id;

    const sent = await sendMessage(alice, conversationId, "大家好，这是群消息");
    expect(sent.statusCode).toBe(201);
    const message = (sent.json() as { message: MessageDTO }).message;
    expect(message.recipientUserId).toBeNull();
    expect(message.senderNickname).toBe("Alice");

    for (const member of [alice, bob, carol]) {
      const messages = await listMessages(member, conversationId);
      expect(messages.some((item) => item.id === message.id && item.body === "大家好，这是群消息")).toBe(true);
    }

    const nonMemberRead = await app.inject({
      method: "GET",
      url: `/v1/conversations/${conversationId}/messages`,
      headers: authorization(dave),
    });
    expect(nonMemberRead.statusCode).toBe(404);

    const nonMemberSend = await sendMessage(dave, conversationId, "闯入");
    expect(nonMemberSend.statusCode).toBe(404);
    expect((nonMemberSend.json() as { error_code: string }).error_code).toBe("CONVERSATION_NOT_FOUND");

    const nonMemberList = await listConversations(dave);
    expect(nonMemberList.some((item) => item.id === conversationId)).toBe(false);

    const bobConversation = (await listConversations(bob)).find((item) => item.id === conversationId);
    expect(bobConversation?.unreadCount).toBe(1);
    expect(bobConversation?.lastMessagePreview).toBe("大家好，这是群消息");
    expect(bobConversation?.lastMessageSenderId).toBe(alice.id);

    const read = await app.inject({
      method: "POST",
      url: `/v1/conversations/${conversationId}/read-receipts`,
      headers: authorization(bob),
      payload: { lastReadSequence: message.sequence },
    });
    expect(read.statusCode).toBe(200);
    expect((await listConversations(bob)).find((item) => item.id === conversationId)?.unreadCount).toBe(0);
    expect((await listConversations(carol)).find((item) => item.id === conversationId)?.unreadCount).toBe(1);
  });

  it("群成员管理：权限校验、改名、添加/移除、退群转让、最后一人解散", async () => {
    const created = await createGroup(alice, [bob.id], "初始群");
    const conversationId = (created.json() as { conversation: ConversationDTO }).conversation.id;

    const memberRename = await app.inject({
      method: "PATCH",
      url: `/v1/conversations/${conversationId}`,
      headers: authorization(bob),
      payload: { title: "被改名" },
    });
    expect(memberRename.statusCode).toBe(403);
    expect((memberRename.json() as { error_code: string }).error_code).toBe("PERMISSION_DENIED");

    const memberAdd = await app.inject({
      method: "POST",
      url: `/v1/conversations/${conversationId}/members`,
      headers: authorization(bob),
      payload: { userIds: [carol.id] },
    });
    expect(memberAdd.statusCode).toBe(403);

    const memberRemove = await app.inject({
      method: "DELETE",
      url: `/v1/conversations/${conversationId}/members/${alice.id}`,
      headers: authorization(bob),
    });
    expect(memberRemove.statusCode).toBe(403);

    const renamed = await app.inject({
      method: "PATCH",
      url: `/v1/conversations/${conversationId}`,
      headers: authorization(alice),
      payload: { title: "新名称" },
    });
    expect(renamed.statusCode).toBe(200);
    expect((renamed.json() as { conversation: ConversationDTO }).conversation.title).toBe("新名称");

    const directRename = await app.inject({
      method: "PATCH",
      url: `/v1/conversations/${conversationId}`,
      headers: authorization(alice),
      payload: { title: "   " },
    });
    expect(directRename.statusCode).toBe(400);

    const added = await app.inject({
      method: "POST",
      url: `/v1/conversations/${conversationId}/members`,
      headers: authorization(alice),
      payload: { userIds: [carol.id] },
    });
    expect(added.statusCode).toBe(200);
    expect((added.json() as { conversation: ConversationDTO }).conversation.memberCount).toBe(3);

    const addedAgain = await app.inject({
      method: "POST",
      url: `/v1/conversations/${conversationId}/members`,
      headers: authorization(alice),
      payload: { userIds: [carol.id] },
    });
    expect(addedAgain.statusCode).toBe(400);

    const addNonFriend = await app.inject({
      method: "POST",
      url: `/v1/conversations/${conversationId}/members`,
      headers: authorization(alice),
      payload: { userIds: [dave.id] },
    });
    expect(addNonFriend.statusCode).toBe(403);
    expect((addNonFriend.json() as { error_code: string }).error_code).toBe("FRIEND_REQUIRED");

    const removed = await app.inject({
      method: "DELETE",
      url: `/v1/conversations/${conversationId}/members/${carol.id}`,
      headers: authorization(alice),
    });
    expect(removed.statusCode).toBe(200);
    const removedRead = await app.inject({
      method: "GET",
      url: `/v1/conversations/${conversationId}/messages`,
      headers: authorization(carol),
    });
    expect(removedRead.statusCode).toBe(404);

    const transferred = await app.inject({
      method: "POST",
      url: `/v1/conversations/${conversationId}/transfer`,
      headers: authorization(alice),
      payload: { userId: bob.id },
    });
    expect(transferred.statusCode).toBe(200);
    const afterTransfer = (transferred.json() as { conversation: ConversationDTO }).conversation;
    expect(afterTransfer.ownerUserId).toBe(bob.id);
    expect(afterTransfer.members.find((m) => m.user.id === bob.id)?.role).toBe("owner");
    expect(afterTransfer.members.find((m) => m.user.id === alice.id)?.role).toBe("member");

    const oldOwnerRename = await app.inject({
      method: "PATCH",
      url: `/v1/conversations/${conversationId}`,
      headers: authorization(alice),
      payload: { title: "无权改名" },
    });
    expect(oldOwnerRename.statusCode).toBe(403);

    // 群主退群：自动转让给最早加入的成员（alice）
    const ownerLeave = await app.inject({
      method: "DELETE",
      url: `/v1/conversations/${conversationId}/members/${bob.id}`,
      headers: authorization(bob),
    });
    expect(ownerLeave.statusCode).toBe(200);
    expect((ownerLeave.json() as { newOwnerUserId: string; dissolved: boolean }).newOwnerUserId).toBe(alice.id);
    expect((ownerLeave.json() as { dissolved: boolean }).dissolved).toBe(false);

    const bobAfterLeave = await app.inject({
      method: "GET",
      url: `/v1/conversations/${conversationId}/messages`,
      headers: authorization(bob),
    });
    expect(bobAfterLeave.statusCode).toBe(404);

    // 最后一人退群：群聊解散
    const lastLeave = await app.inject({
      method: "DELETE",
      url: `/v1/conversations/${conversationId}/members/${alice.id}`,
      headers: authorization(alice),
    });
    expect(lastLeave.statusCode).toBe(200);
    expect((lastLeave.json() as { dissolved: boolean }).dissolved).toBe(true);

    const afterDissolve = await app.inject({
      method: "GET",
      url: `/v1/conversations/${conversationId}/messages`,
      headers: authorization(alice),
    });
    expect(afterDissolve.statusCode).toBe(404);
    expect((await listConversations(alice)).some((item) => item.id === conversationId)).toBe(false);

    const audits = await db.auditEvent.findMany({
      where: { resourceId: conversationId, action: { in: ["group.update", "group.member.add", "group.member.remove", "group.transfer", "group.dissolve"] } },
    });
    expect(audits.some((item) => item.action === "group.dissolve")).toBe(true);
    expect(audits.some((item) => item.action === "group.transfer")).toBe(true);
  });

  it("群内 Agent 对话：自己的 Agent 无需分享、他人 Agent 需分享授权、非成员 Agent 拒绝、任务请求被明确拒绝", async () => {
    const agentResp = await app.inject({
      method: "POST",
      url: "/v1/agents",
      headers: authorization(alice),
      payload: { displayName: "Alice Echo", provider: "echo" },
    });
    expect(agentResp.statusCode).toBe(201);
    const aliceAgent = agentResp.json() as { id: string };

    const daveAgentResp = await app.inject({
      method: "POST",
      url: "/v1/agents",
      headers: authorization(dave),
      payload: { displayName: "Dave Echo", provider: "echo" },
    });
    const daveAgent = daveAgentResp.json() as { id: string };

    const created = await createGroup(alice, [bob.id, carol.id], "Agent 讨论组");
    const conversationId = (created.json() as { conversation: ConversationDTO }).conversation.id;

    const ownSend = await sendMessage(alice, conversationId, "让我的 Echo 回复", { targetAgentId: aliceAgent.id });
    expect(ownSend.statusCode).toBe(201);
    const ownMessage = (ownSend.json() as { message: MessageDTO }).message;
    expect(ownMessage.targetAgentId).toBe(aliceAgent.id);

    const afterOwn = await listMessages(bob, conversationId);
    const echoReply = afterOwn.find((item) => item.type === "agent_reply" && item.targetAgentId === aliceAgent.id);
    expect(echoReply?.body).toBe("Echo: 让我的 Echo 回复");

    const bobUnshared = await sendMessage(bob, conversationId, "借用 Alice 的 Agent", { targetAgentId: aliceAgent.id });
    expect(bobUnshared.statusCode).toBe(403);
    expect((bobUnshared.json() as { error_code: string }).error_code).toBe("AGENT_NOT_SHARED");

    const share = await app.inject({
      method: "POST",
      url: `/v1/agents/${aliceAgent.id}/permissions`,
      headers: authorization(alice),
      payload: { userId: bob.id, allowedTypes: ["text", "task_request"] },
    });
    expect(share.statusCode).toBe(201);

    const bobShared = await sendMessage(bob, conversationId, "借用 Alice 的 Agent", { targetAgentId: aliceAgent.id });
    expect(bobShared.statusCode).toBe(201);

    const agentsForBob = await app.inject({
      method: "GET",
      url: `/v1/conversations/${conversationId}/agents`,
      headers: authorization(bob),
    });
    expect(agentsForBob.statusCode).toBe(200);
    const agentList = agentsForBob.json() as Array<{ id: string }>;
    expect(agentList.some((item) => item.id === aliceAgent.id)).toBe(true);

    const outsiderAgent = await sendMessage(alice, conversationId, "用非成员的 Agent", { targetAgentId: daveAgent.id });
    expect(outsiderAgent.statusCode).toBe(404);
    expect((outsiderAgent.json() as { error_code: string }).error_code).toBe("AGENT_NOT_FOUND");

    const taskInGroup = await app.inject({
      method: "POST",
      url: "/v1/tasks",
      headers: authorization(bob),
      payload: {
        conversationId,
        targetAgentId: aliceAgent.id,
        goal: "群聊里的任务",
        clientMessageId: crypto.randomUUID(),
        scope: { tools: [], allowedPaths: [], timeoutSeconds: 60 },
      },
    });
    expect(taskInGroup.statusCode).toBe(400);
    expect((taskInGroup.json() as { error_code: string }).error_code).toBe("MESSAGE_TYPE_NOT_ALLOWED");
  });

  it("群附件访问控制、群消息搜索与撤回", async () => {
    const created = await createGroup(alice, [bob.id, carol.id], "附件与搜索");
    const conversationId = (created.json() as { conversation: ConversationDTO }).conversation.id;

    const upload = await app.inject({
      method: "POST",
      url: "/v1/attachments",
      headers: authorization(bob),
      payload: {
        fileName: "group-note.txt",
        mimeType: "text/plain",
        dataBase64: Buffer.from("group attachment content").toString("base64"),
      },
    });
    expect(upload.statusCode).toBe(201);
    const attachment = upload.json() as { id: string };

    const attachmentMessage = await app.inject({
      method: "POST",
      url: `/v1/conversations/${conversationId}/messages`,
      headers: authorization(bob),
      payload: { type: "attachment", body: "", clientMessageId: crypto.randomUUID(), attachmentIds: [attachment.id] },
    });
    expect(attachmentMessage.statusCode).toBe(201);

    const memberDownload = await app.inject({
      method: "GET",
      url: `/v1/attachments/${attachment.id}`,
      headers: authorization(carol),
    });
    expect(memberDownload.statusCode).toBe(200);
    expect(memberDownload.body).toBe("group attachment content");

    const outsiderDownload = await app.inject({
      method: "GET",
      url: `/v1/attachments/${attachment.id}`,
      headers: authorization(dave),
    });
    expect(outsiderDownload.statusCode).toBe(404);

    const keyword = "greece-unique-token";
    const sent = await sendMessage(alice, conversationId, `群消息包含 ${keyword}`);
    expect(sent.statusCode).toBe(201);
    const messageId = (sent.json() as { message: MessageDTO }).message.id;

    const bobSearch = await app.inject({
      method: "GET",
      url: `/v1/messages/search?q=${keyword}`,
      headers: authorization(bob),
    });
    expect(bobSearch.statusCode).toBe(200);
    const bobHits = bobSearch.json() as Array<{ id: string; conversationId: string; conversationType: string; conversationTitle: string | null; peer: unknown; senderNickname?: string | null }>;
    const hit = bobHits.find((item) => item.id === messageId);
    expect(hit?.conversationType).toBe("group");
    expect(hit?.conversationTitle).toBe("附件与搜索");
    expect(hit?.peer).toBeNull();
    expect(hit?.senderNickname).toBe("Alice");

    const daveSearch = await app.inject({
      method: "GET",
      url: `/v1/messages/search?q=${keyword}`,
      headers: authorization(dave),
    });
    expect((daveSearch.json() as unknown[]).some((item) => (item as { id: string }).id === messageId)).toBe(false);

    const bobRecall = await app.inject({
      method: "POST",
      url: `/v1/messages/${messageId}/recall`,
      headers: authorization(bob),
    });
    expect(bobRecall.statusCode).toBe(403);

    const aliceRecall = await app.inject({
      method: "POST",
      url: `/v1/messages/${messageId}/recall`,
      headers: authorization(alice),
    });
    expect(aliceRecall.statusCode).toBe(200);
    expect((aliceRecall.json() as { message: MessageDTO }).message.recalledAt).toBeTruthy();
  });
});
