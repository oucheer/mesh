import type { FastifyInstance } from "fastify";

export type TestUser = {
  id: string;
  handle: string;
  token: string;
};

type RegisterResponse = {
  token: string;
  user: { id: string; handle: string };
};

export async function registerUser(
  app: FastifyInstance,
  handle: string,
  nickname = handle,
): Promise<TestUser> {
  const response = await app.inject({
    method: "POST",
    url: "/v1/auth/register",
    payload: { handle, nickname, password: "password123" },
  });
  if (response.statusCode !== 201) {
    throw new Error(`注册测试用户失败：${response.statusCode} ${response.body}`);
  }
  const body = response.json() as RegisterResponse;
  return { id: body.user.id, handle: body.user.handle, token: body.token };
}

export async function createFriendPair(
  app: FastifyInstance,
  first: TestUser,
  second: TestUser,
): Promise<{ conversationId: string }> {
  const request = await app.inject({
    method: "POST",
    url: "/v1/friend-requests",
    headers: authorization(first),
    payload: { handle: second.handle },
  });
  if (request.statusCode !== 201) {
    throw new Error(`创建好友申请失败：${request.statusCode} ${request.body}`);
  }
  const requestId = (request.json() as { requestId: string }).requestId;
  const decision = await app.inject({
    method: "POST",
    url: `/v1/friend-requests/${requestId}/decision`,
    headers: authorization(second),
    payload: { decision: "accept" },
  });
  if (decision.statusCode !== 200) {
    throw new Error(`接受好友申请失败：${decision.statusCode} ${decision.body}`);
  }
  return { conversationId: (decision.json() as { conversationId: string }).conversationId };
}

export function authorization(user: Pick<TestUser, "token">): Record<string, string> {
  return { authorization: `Bearer ${user.token}` };
}
