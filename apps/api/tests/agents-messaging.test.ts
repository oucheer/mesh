import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, type TestApp } from "./helpers/test-app.js";
import { authorization, createFriendPair, registerUser, type TestUser } from "./helpers/users.js";

type AgentResponse = { id: string; displayName: string; provider: string };
type PermissionResponse = { id: string };

async function createAgent(
  app: TestApp,
  owner: TestUser,
  displayName: string,
): Promise<AgentResponse> {
  const response = await app.inject({
    method: "POST",
    url: "/v1/agents",
    headers: authorization(owner),
    payload: { displayName, provider: "echo" },
  });
  expect(response.statusCode).toBe(201);
  return response.json() as AgentResponse;
}

describe("Agent 分享与消息路由", () => {
  let app: TestApp;
  let db: PrismaClient;
  let cleanup: () => Promise<void>;
  let alice: TestUser;
  let bob: TestUser;
  let conversationId: string;
  let sharedAgent: AgentResponse;
  let privateAgent: AgentResponse;
  let permissionId: string;

  beforeAll(async () => {
    const created = await createTestApp();
    app = created.app;
    db = created.db;
    cleanup = created.cleanup;

    alice = await registerUser(app, "agent_alice");
    bob = await registerUser(app, "agent_bob");
    conversationId = (await createFriendPair(app, alice, bob)).conversationId;
    sharedAgent = await createAgent(app, bob, "Bob Shared Echo");
    privateAgent = await createAgent(app, bob, "Bob Private Echo");

    const granted = await app.inject({
      method: "POST",
      url: `/v1/agents/${sharedAgent.id}/permissions`,
      headers: authorization(bob),
      payload: { userId: alice.id, allowedTypes: ["text"] },
    });
    expect(granted.statusCode).toBe(201);
    permissionId = (granted.json() as PermissionResponse).id;
  });

  afterAll(async () => {
    await cleanup();
  });

  it("TC-007：授权 Agent 接收普通消息并回传回复", async () => {
    const sent = await app.inject({
      method: "POST",
      url: `/v1/conversations/${conversationId}/messages`,
      headers: authorization(alice),
      payload: {
        body: "hello agent",
        clientMessageId: "agent-roundtrip",
        targetAgentId: sharedAgent.id,
      },
    });
    expect(sent.statusCode).toBe(201);
    const body = sent.json() as { message: { id: string; deliveryState: string }; duplicate: boolean };
    expect(body.duplicate).toBe(false);
    expect((await db.message.findUniqueOrThrow({ where: { id: body.message.id } })).deliveryState).toBe("processing");

    const history = await app.inject({
      method: "GET",
      url: `/v1/conversations/${conversationId}/messages`,
      headers: authorization(alice),
    });
    const messages = (history.json() as {
      messages: { type: string; body: string; correlationId: string | null }[];
    }).messages;
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "agent_reply",
          body: "Echo: hello agent",
          correlationId: body.message.id,
        }),
      ]),
    );
  });

  it("TC-008：未分享 Agent 拒绝路由且不落消息", async () => {
    const sent = await app.inject({
      method: "POST",
      url: `/v1/conversations/${conversationId}/messages`,
      headers: authorization(alice),
      payload: {
        body: "private message",
        clientMessageId: "private-agent",
        targetAgentId: privateAgent.id,
      },
    });
    expect(sent.statusCode).toBe(403);
    expect(sent.json()).toMatchObject({ error_code: "AGENT_NOT_SHARED" });
    const count = await db.message.count({
      where: { conversationId, clientMessageId: "private-agent" },
    });
    expect(count).toBe(0);
  });

  it("TC-010：同一 clientMessageId 幂等返回原消息", async () => {
    const first = await app.inject({
      method: "POST",
      url: `/v1/conversations/${conversationId}/messages`,
      headers: authorization(alice),
      payload: { body: "retry me", clientMessageId: "idempotent-message" },
    });
    expect(first.statusCode).toBe(201);
    const retry = await app.inject({
      method: "POST",
      url: `/v1/conversations/${conversationId}/messages`,
      headers: authorization(alice),
      payload: { body: "retry me", clientMessageId: "idempotent-message" },
    });
    expect(retry.statusCode).toBe(200);
    const firstBody = first.json() as { message: { id: string } };
    const retryBody = retry.json() as { message: { id: string }; duplicate: boolean };
    expect(retryBody.duplicate).toBe(true);
    expect(retryBody.message.id).toBe(firstBody.message.id);
    expect(await db.message.count({ where: { clientMessageId: "idempotent-message" } })).toBe(1);
  });

  it("MVP 普通聊天不支持 task_request", async () => {
    const sent = await app.inject({
      method: "POST",
      url: `/v1/conversations/${conversationId}/messages`,
      headers: authorization(alice),
      payload: { type: "task_request", body: "run task", clientMessageId: "task-request" },
    });
    expect(sent.statusCode).toBe(400);
    expect(sent.json()).toMatchObject({ error_code: "MESSAGE_TYPE_NOT_ALLOWED" });
  });

  it("本地自定义 Provider 可创建且真实在线状态不被 Provider 列表覆盖", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/v1/agents",
      headers: authorization(bob),
      payload: { displayName: "Bob Local Agent", provider: " Local Agent " },
    });
    expect(created.statusCode).toBe(201);
    const agent = created.json() as AgentResponse;
    expect(agent.provider).toBe("local_agent");

    await db.agent.update({
      where: { id: agent.id },
      data: { status: "online" },
    });
    const agents = await app.inject({
      method: "GET",
      url: "/v1/agents",
      headers: authorization(bob),
    });
    expect(agents.json() as AgentResponse[]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: agent.id, provider: "local_agent", status: "online" }),
      ]),
    );
  });

  it("非法 Provider 标识被拒绝", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/v1/agents",
      headers: authorization(bob),
      payload: { displayName: "Invalid Provider Agent", provider: "not valid!" },
    });
    expect(created.statusCode).toBe(422);
    expect(created.json()).toMatchObject({ error_code: "VALIDATION_ERROR" });
  });

  it("TC-012：撤销分享后后续消息被拒绝", async () => {
    const visible = await app.inject({
      method: "GET",
      url: `/v1/conversations/${conversationId}/agents`,
      headers: authorization(alice),
    });
    expect(visible.statusCode).toBe(200);
    expect(visible.json() as AgentResponse[]).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: sharedAgent.id })]),
    );

    const revoked = await app.inject({
      method: "DELETE",
      url: `/v1/agents/${sharedAgent.id}/permissions/${permissionId}`,
      headers: authorization(bob),
    });
    expect(revoked.statusCode).toBe(200);

    const sent = await app.inject({
      method: "POST",
      url: `/v1/conversations/${conversationId}/messages`,
      headers: authorization(alice),
      payload: {
        body: "after revoke",
        clientMessageId: "after-revoke",
        targetAgentId: sharedAgent.id,
      },
    });
    expect(sent.statusCode).toBe(403);
    expect(sent.json()).toMatchObject({ error_code: "AGENT_NOT_SHARED" });
    expect(await db.message.count({ where: { clientMessageId: "after-revoke" } })).toBe(0);
  });
});
