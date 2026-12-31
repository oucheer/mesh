import { createHash, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, type TestApp } from "./helpers/test-app.js";
import { authorization, registerUser, type TestUser } from "./helpers/users.js";

const CLIENT_ID = "mesh-client";
const CLIENT_SECRET = "mesh-secret";

type AuthorizationRecord = { redirectUri: string; challenge: string; subject: string; used: boolean };

describe("Provider OAuth 登录身份绑定与登录", () => {
  let app: TestApp;
  let db: Awaited<ReturnType<typeof createTestApp>>["db"];
  let cleanup: () => Promise<void>;
  let providerServer: Server;
  let providerBase = "";
  let alice: TestUser;
  let bob: TestUser;
  let mockSubject = "subject-alice";
  const codes = new Map<string, AuthorizationRecord>();
  const tokens = new Map<string, string>();
  let redirectUri = "";
  const originalProviders = process.env.MESH_OAUTH_PROVIDERS;

  function configureProvider(overrides: Record<string, unknown> = {}) {
    process.env.MESH_OAUTH_PROVIDERS = JSON.stringify([
      {
        id: "mock",
        displayName: "Mock Provider",
        authorizationUrl: `${providerBase}/authorize`,
        tokenUrl: `${providerBase}/token`,
        userInfoUrl: `${providerBase}/userinfo`,
        clientId: CLIENT_ID,
        clientSecret: CLIENT_SECRET,
        redirectUri,
        scopes: ["profile"],
        ...overrides,
      },
    ]);
  }

  async function startOAuth(intent: "bind" | "login", user?: TestUser) {
    return app.inject({
      method: "POST",
      url: "/v1/oauth/mock/start",
      headers: user ? authorization(user) : {},
      payload: { intent },
    });
  }

  /** 走完 mock 授权端点重定向 + 回调 API，返回最终跳转到的 Web 地址。 */
  async function completeAuthorization(authorizationUrl: string): Promise<string> {
    const authorizeResponse = await fetch(authorizationUrl, { redirect: "manual" });
    expect(authorizeResponse.status).toBe(302);
    const callbackUrl = new URL(authorizeResponse.headers.get("location") ?? "");
    expect(callbackUrl.pathname).toBe("/v1/oauth/mock/callback");
    const callback = await app.inject({
      method: "GET",
      url: `${callbackUrl.pathname}${callbackUrl.search}`,
    });
    expect(callback.statusCode).toBe(302);
    return callback.headers.location as string;
  }

  beforeAll(async () => {
    providerServer = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/authorize") {
        const clientId = url.searchParams.get("client_id");
        const targetUri = url.searchParams.get("redirect_uri") ?? "";
        const state = url.searchParams.get("state") ?? "";
        const challenge = url.searchParams.get("code_challenge");
        const method = url.searchParams.get("code_challenge_method");
        if (clientId !== CLIENT_ID || !targetUri || !state || method !== "S256" || !challenge) {
          res.writeHead(400);
          res.end("bad authorize request");
          return;
        }
        const code = `code-${randomUUID()}`;
        codes.set(code, { redirectUri: targetUri, challenge, subject: mockSubject, used: false });
        const target = new URL(targetUri);
        target.searchParams.set("code", code);
        target.searchParams.set("state", state);
        res.writeHead(302, { Location: target.toString() });
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        if (req.method === "POST" && url.pathname === "/token") {
          const form = new URLSearchParams(body);
          const basic = req.headers.authorization?.startsWith("Basic ")
            ? Buffer.from(req.headers.authorization.slice(6), "base64").toString("utf8").split(":")
            : null;
          const clientId = basic ? basic[0] : form.get("client_id");
          const clientSecret = basic ? basic.slice(1).join(":") : form.get("client_secret");
          if (clientId !== CLIENT_ID || clientSecret !== CLIENT_SECRET || form.get("grant_type") !== "authorization_code") {
            res.writeHead(401, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "invalid_client" }));
            return;
          }
          const record = codes.get(form.get("code") ?? "");
          if (!record || record.used || form.get("redirect_uri") !== record.redirectUri) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "invalid_grant" }));
            return;
          }
          const verifier = form.get("code_verifier") ?? "";
          const challenge = createHash("sha256").update(verifier).digest("base64url");
          if (challenge !== record.challenge) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "invalid_grant", error_description: "pkce" }));
            return;
          }
          record.used = true;
          const accessToken = `token-${randomUUID()}`;
          tokens.set(accessToken, record.subject);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ access_token: accessToken, token_type: "Bearer", expires_in: 3600 }));
          return;
        }
        if (req.method === "GET" && url.pathname === "/userinfo") {
          const token = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
          const subject = tokens.get(token);
          if (!subject) {
            res.writeHead(401, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "invalid_token" }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ sub: subject, name: `Mock ${subject}` }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((resolve) => providerServer.listen(0, "127.0.0.1", resolve));
    providerBase = `http://127.0.0.1:${(providerServer.address() as AddressInfo).port}`;

    const created = await createTestApp();
    app = created.app;
    db = created.db;
    cleanup = created.cleanup;
    await app.listen({ port: 0, host: "127.0.0.1" });
    const apiAddress = app.server.address() as AddressInfo;
    redirectUri = `http://127.0.0.1:${apiAddress.port}/v1/oauth/mock/callback`;

    alice = await registerUser(app, "oauth_alice", "Alice");
    bob = await registerUser(app, "oauth_bob", "Bob");
  });

  afterAll(async () => {
    if (originalProviders === undefined) delete process.env.MESH_OAUTH_PROVIDERS;
    else process.env.MESH_OAUTH_PROVIDERS = originalProviders;
    await cleanup();
    await new Promise<void>((resolve) => providerServer.close(() => resolve()));
  });

  it("未配置 Provider 时不暴露入口，发起 OAuth 返回 404 OAUTH_NOT_CONFIGURED", async () => {
    delete process.env.MESH_OAUTH_PROVIDERS;
    const list = await app.inject({ method: "GET", url: "/v1/auth/providers" });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual({ providers: [] });
    const start = await startOAuth("login");
    expect(start.statusCode).toBe(404);
    expect((start.json() as { error_code: string }).error_code).toBe("OAUTH_NOT_CONFIGURED");
  });

  it("已配置 Provider：列出登录方式；未绑定身份的第三方登录被明确拒绝", async () => {
    configureProvider();
    const list = await app.inject({ method: "GET", url: "/v1/auth/providers" });
    expect(list.json()).toEqual({
      providers: [{ id: "mock", displayName: "Mock Provider", supportsBind: true, supportsLogin: true }],
    });

    mockSubject = "subject-unbound";
    const start = await startOAuth("login");
    expect(start.statusCode).toBe(200);
    const startBody = start.json() as { authorizationUrl: string; expiresAt: string };
    const authUrl = new URL(startBody.authorizationUrl);
    expect(authUrl.searchParams.get("client_id")).toBe(CLIENT_ID);
    expect(authUrl.searchParams.get("redirect_uri")).toBe(redirectUri);
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authUrl.searchParams.get("state")).toBeTruthy();
    expect(startBody.expiresAt).toBeTruthy();

    const location = await completeAuthorization(startBody.authorizationUrl);
    expect(location).toBe("http://localhost:5173/?oauth_error=identity_not_bound&provider=mock");
  });

  it("绑定身份需要登录；绑定成功后可用第三方登录换取 MESH 会话，且一次性凭证不可重放", async () => {
    mockSubject = "subject-alice";
    // 未登录不能绑定
    const anonymousBind = await startOAuth("bind");
    expect(anonymousBind.statusCode).toBe(401);

    // alice 绑定 mock 身份
    const bindStart = await startOAuth("bind", alice);
    expect(bindStart.statusCode).toBe(200);
    const bindLocation = await completeAuthorization(
      (bindStart.json() as { authorizationUrl: string }).authorizationUrl,
    );
    expect(bindLocation).toBe("http://localhost:5173/?oauth=bound&provider=mock");

    const identities = await app.inject({ method: "GET", url: "/v1/me/identities", headers: authorization(alice) });
    expect(identities.statusCode).toBe(200);
    const list = identities.json() as { id: string; provider: string; providerLabel: string; displayName: string }[];
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      provider: "mock",
      providerLabel: "Mock Provider",
      displayName: "Mock subject-alice",
    });
    expect(await db.auditEvent.count({ where: { actorUserId: alice.id, action: "oauth.bind", decision: null } })).toBeGreaterThan(0);

    // bob 绑定同一个 Provider 身份 → 冲突，不能劫持 alice 的身份
    const conflictStart = await startOAuth("bind", bob);
    const conflictLocation = await completeAuthorization(
      (conflictStart.json() as { authorizationUrl: string }).authorizationUrl,
    );
    expect(conflictLocation).toBe("http://localhost:5173/?oauth_error=identity_conflict&provider=mock");
    const bobIdentities = await app.inject({ method: "GET", url: "/v1/me/identities", headers: authorization(bob) });
    expect(bobIdentities.json()).toEqual([]);

    // 第三方登录 alice
    const loginStart = await startOAuth("login");
    expect(loginStart.statusCode).toBe(200);
    const loginLocation = await completeAuthorization(
      (loginStart.json() as { authorizationUrl: string }).authorizationUrl,
    );
    expect(loginLocation.startsWith("http://localhost:5173/#oauth_code=")).toBe(true);
    const loginCode = decodeURIComponent(loginLocation.split("#oauth_code=")[1] ?? "");
    expect(loginCode.length).toBeGreaterThan(20);

    const exchanged = await app.inject({
      method: "POST",
      url: "/v1/auth/oauth/exchange",
      payload: { code: loginCode },
    });
    expect(exchanged.statusCode).toBe(200);
    const session = exchanged.json() as { token: string; user: { id: string; handle: string } };
    expect(session.user).toMatchObject({ id: alice.id, handle: alice.handle });
    const me = await app.inject({
      method: "GET",
      url: "/v1/me",
      headers: { authorization: `Bearer ${session.token}` },
    });
    expect(me.statusCode).toBe(200);
    expect((me.json() as { id: string }).id).toBe(alice.id);

    // 一次性凭证不可重放
    const replay = await app.inject({
      method: "POST",
      url: "/v1/auth/oauth/exchange",
      payload: { code: loginCode },
    });
    expect(replay.statusCode).toBe(400);
    expect((replay.json() as { error_code: string }).error_code).toBe("OAUTH_EXCHANGE_FAILED");
  });

  it("state 一次性且不可伪造：重放或伪造 state 均返回 invalid_state", async () => {
    configureProvider();
    mockSubject = "subject-alice";
    const start = await startOAuth("login");
    const authorizationUrl = new URL((start.json() as { authorizationUrl: string }).authorizationUrl);
    const state = authorizationUrl.searchParams.get("state") ?? "";

    // 伪造 state
    const forged = await app.inject({
      method: "GET",
      url: "/v1/oauth/mock/callback?code=whatever&state=forged-state",
    });
    expect(forged.statusCode).toBe(302);
    expect(forged.headers.location).toBe("http://localhost:5173/?oauth_error=invalid_state&provider=mock");

    // 正常完成一次，随后重放同一 state
    const first = await completeAuthorization(authorizationUrl.toString());
    expect(first.startsWith("http://localhost:5173/#oauth_code=")).toBe(true);
    const replay = await app.inject({
      method: "GET",
      url: `/v1/oauth/mock/callback?code=whatever&state=${encodeURIComponent(state)}`,
    });
    expect(replay.statusCode).toBe(302);
    expect(replay.headers.location).toBe("http://localhost:5173/?oauth_error=invalid_state&provider=mock");
  });

  it("解绑登录身份后不能再用该身份登录；跨用户解绑返回 404", async () => {
    configureProvider();
    mockSubject = "subject-alice";
    const identities = await app.inject({ method: "GET", url: "/v1/me/identities", headers: authorization(alice) });
    const identityId = (identities.json() as { id: string }[])[0]!.id;

    const crossUser = await app.inject({
      method: "DELETE",
      url: `/v1/me/identities/${identityId}`,
      headers: authorization(bob),
    });
    expect(crossUser.statusCode).toBe(404);
    expect((crossUser.json() as { error_code: string }).error_code).toBe("IDENTITY_NOT_FOUND");

    const unlinked = await app.inject({
      method: "DELETE",
      url: `/v1/me/identities/${identityId}`,
      headers: authorization(alice),
    });
    expect(unlinked.statusCode).toBe(200);
    expect(await db.auditEvent.count({ where: { actorUserId: alice.id, action: "oauth.unlink" } })).toBe(1);

    const loginStart = await startOAuth("login");
    const location = await completeAuthorization(
      (loginStart.json() as { authorizationUrl: string }).authorizationUrl,
    );
    expect(location).toBe("http://localhost:5173/?oauth_error=identity_not_bound&provider=mock");
  });

  it("配置项非法或 redirectUri 缺失时安全忽略/回退", async () => {
    configureProvider();
    const entries = JSON.parse(process.env.MESH_OAUTH_PROVIDERS ?? "[]") as Record<string, unknown>[];
    entries.push({
      id: "INVALID ID",
      displayName: "Bad Provider",
      authorizationUrl: "ftp://bad",
      tokenUrl: "ftp://bad",
      userInfoUrl: "ftp://bad",
      clientId: "x",
      clientSecret: "y",
    });
    process.env.MESH_OAUTH_PROVIDERS = JSON.stringify(entries);
    const list = await app.inject({ method: "GET", url: "/v1/auth/providers" });
    // 非法条目被忽略，合法条目保留
    expect((list.json() as { providers: { id: string }[] }).providers.map((item) => item.id)).toEqual(["mock"]);

    // 未显式配置 redirectUri 时按当前 API 地址推导回调地址
    configureProvider({ redirectUri: undefined });
    const fallback = await startOAuth("login");
    expect(fallback.statusCode).toBe(200);
    const authorizationUrl = new URL((fallback.json() as { authorizationUrl: string }).authorizationUrl);
    expect(authorizationUrl.searchParams.get("redirect_uri")).toMatch(/\/v1\/oauth\/mock\/callback$/);

    process.env.MESH_OAUTH_PROVIDERS = "not-json";
    const broken = await app.inject({ method: "GET", url: "/v1/auth/providers" });
    expect(broken.json()).toEqual({ providers: [] });
    configureProvider();
  });
});
