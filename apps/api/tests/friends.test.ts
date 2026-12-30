import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, type TestApp } from "./helpers/test-app.js";
import { authorization, createFriendPair, registerUser } from "./helpers/users.js";

describe("好友关系与权限", () => {
  let app: TestApp;
  let cleanup: () => Promise<void>;

  beforeAll(async () => {
    const created = await createTestApp();
    app = created.app;
    cleanup = created.cleanup;
  });

  afterAll(async () => {
    await cleanup();
  });

  it("TC-004：好友申请接受后建立关系和会话", async () => {
    const alice = await registerUser(app, "friend_alice");
    const bob = await registerUser(app, "friend_bob");
    const { conversationId } = await createFriendPair(app, alice, bob);

    const friends = await app.inject({
      method: "GET",
      url: "/v1/friends",
      headers: authorization(alice),
    });
    expect(friends.statusCode).toBe(200);
    const body = friends.json() as { user: { id: string }; conversationId: string | null }[];
    expect(body).toHaveLength(1);
    expect(body[0]?.user.id).toBe(bob.id);
    expect(body[0]?.conversationId).toBe(conversationId);
  });

  it("TC-005：重复好友申请幂等拒绝", async () => {
    const carol = await registerUser(app, "friend_carol");
    const dave = await registerUser(app, "friend_dave");
    const first = await app.inject({
      method: "POST",
      url: "/v1/friend-requests",
      headers: authorization(carol),
      payload: { handle: dave.handle },
    });
    expect(first.statusCode).toBe(201);
    const duplicate = await app.inject({
      method: "POST",
      url: "/v1/friend-requests",
      headers: authorization(carol),
      payload: { handle: dave.handle },
    });
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json()).toMatchObject({ error_code: "FRIEND_REQUEST_PENDING" });
  });

  it("TC-006：非好友无法建立会话或发送消息", async () => {
    const erin = await registerUser(app, "friend_erin");
    const frank = await registerUser(app, "friend_frank");
    const created = await app.inject({
      method: "POST",
      url: "/v1/conversations/direct",
      headers: authorization(erin),
      payload: { userId: frank.id },
    });
    expect(created.statusCode).toBe(403);
    expect(created.json()).toMatchObject({ error_code: "FRIEND_REQUIRED" });
  });

  it("TC-014：拉黑后好友关系移除且消息和申请被拦截", async () => {
    const grace = await registerUser(app, "friend_grace");
    const henry = await registerUser(app, "friend_henry");
    const { conversationId } = await createFriendPair(app, grace, henry);

    const block = await app.inject({
      method: "POST",
      url: `/v1/blocks/${grace.id}`,
      headers: authorization(henry),
    });
    expect(block.statusCode).toBe(200);

    const message = await app.inject({
      method: "POST",
      url: `/v1/conversations/${conversationId}/messages`,
      headers: authorization(grace),
      payload: { body: "拉黑后不应投递", clientMessageId: "blocked-message" },
    });
    expect(message.statusCode).toBe(403);
    expect(message.json()).toMatchObject({ error_code: "USER_BLOCKED" });

    const request = await app.inject({
      method: "POST",
      url: "/v1/friend-requests",
      headers: authorization(grace),
      payload: { handle: henry.handle },
    });
    expect(request.statusCode).toBe(403);
    expect(request.json()).toMatchObject({ error_code: "USER_BLOCKED" });
  });
});
