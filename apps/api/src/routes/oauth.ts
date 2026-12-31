import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { ERROR_CODES, type OAuthIdentityDTO, type OAuthProviderInfo } from "@mesh/contracts";
import { db } from "../db.js";
import { AppError } from "../errors.js";
import { env } from "../env.js";
import { requireAuth } from "../auth/session.js";
import { hashOpaqueToken } from "../auth/opaque.js";
import { consume } from "../services/rate-limit.js";
import { recordAudit } from "../services/audit.js";
import {
  findOAuthProvider,
  listOAuthProviders,
  pkceChallenge,
  resolveRedirectUri,
  type OAuthProviderConfig,
} from "../services/oauth.js";
import { createSession, publicSelf } from "./auth.js";

const STATE_TTL_MS = 10 * 60 * 1000;
const LOGIN_CODE_TTL_MS = 2 * 60 * 1000;

function webUrl(pathAndQuery: string): string {
  return `${env.webOrigin.replace(/\/+$/, "")}/${pathAndQuery}`;
}

function redirectWithError(_request: FastifyRequest, reply: FastifyReply, code: string, providerId?: string) {
  const query = `oauth_error=${encodeURIComponent(code)}${providerId ? `&provider=${encodeURIComponent(providerId)}` : ""}`;
  return reply.code(302).header("Location", webUrl(`?${query}`)).header("Cache-Control", "no-store").send();
}

async function exchangeCodeForProfile(
  provider: OAuthProviderConfig,
  request: FastifyRequest,
  code: string,
  codeVerifier: string | null,
): Promise<{ subject: string; displayName: string | null } | null> {
  const redirectUri = resolveRedirectUri(provider, request);
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
  });
  const headers: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
    Accept: "application/json",
  };
  if (provider.tokenAuth === "basic") {
    headers.Authorization = `Basic ${Buffer.from(`${provider.clientId}:${provider.clientSecret}`).toString("base64")}`;
  } else {
    form.set("client_id", provider.clientId);
    form.set("client_secret", provider.clientSecret);
  }
  if (codeVerifier) form.set("code_verifier", codeVerifier);

  let accessToken = "";
  try {
    const tokenResponse = await fetch(provider.tokenUrl, {
      method: "POST",
      headers,
      body: form.toString(),
    });
    if (!tokenResponse.ok) return null;
    const tokenPayload = (await tokenResponse.json().catch(() => null)) as { access_token?: unknown } | null;
    accessToken = typeof tokenPayload?.access_token === "string" ? tokenPayload.access_token : "";
  } catch {
    return null;
  }
  if (!accessToken) return null;

  let profile: Record<string, unknown> | null = null;
  try {
    const infoResponse = await fetch(provider.userInfoUrl, {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
    });
    if (infoResponse.ok) {
      const json = await infoResponse.json().catch(() => null);
      if (json && typeof json === "object" && !Array.isArray(json)) profile = json as Record<string, unknown>;
    }
  } catch {
    profile = null;
  }
  if (!profile) return null;
  const rawSubject = profile[provider.subjectField];
  const subject =
    typeof rawSubject === "string"
      ? rawSubject.trim()
      : typeof rawSubject === "number"
        ? String(rawSubject)
        : "";
  if (!subject || subject.length > 255) return null;
  const rawName = profile[provider.nameField];
  const displayName = typeof rawName === "string" ? rawName.trim().slice(0, 120) || null : null;
  return { subject, displayName };
}

export function registerOAuthRoutes(app: FastifyInstance): void {
  /** 已配置的第三方登录身份 Provider 列表；未配置时为空数组，UI 不展示可点击入口。 */
  app.get("/v1/auth/providers", async () => {
    const providers: OAuthProviderInfo[] = listOAuthProviders().map((provider) => ({
      id: provider.id,
      displayName: provider.displayName,
      supportsBind: true,
      supportsLogin: true,
    }));
    return { providers };
  });

  /** 发起 OAuth：bind 需已登录（绑定到当前账号）；login 用于已绑定身份的快捷登录。 */
  app.post("/v1/oauth/:provider/start", async (request) => {
    const params = request.params as { provider?: string };
    const provider = findOAuthProvider(params.provider ?? "");
    if (!provider) {
      throw new AppError(404, ERROR_CODES.OAUTH_NOT_CONFIGURED, "该第三方登录方式未配置");
    }
    const body = (request.body ?? {}) as { intent?: unknown };
    const intent = body.intent === undefined ? "login" : body.intent;
    if (intent !== "bind" && intent !== "login") {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "intent 仅支持 bind 或 login");
    }
    let userId: string | null = null;
    if (intent === "bind") {
      const auth = requireAuth(request);
      const user = await db.user.findUnique({ where: { id: auth.id } });
      if (!user || user.deletedAt || user.status !== "active") {
        throw new AppError(404, ERROR_CODES.USER_NOT_FOUND, "用户不存在");
      }
      userId = auth.id;
    }
    if (!consume(`oauth-start:${request.ip}`, 60, 60 * 1000)) {
      throw new AppError(429, ERROR_CODES.RATE_LIMITED, "请求过于频繁，请稍后再试");
    }

    const now = new Date();
    // 顺带清理过期的 OAuth 一次性记录，避免表无限增长。
    await db.oauthState.deleteMany({ where: { expiresAt: { lt: new Date(now.getTime() - 60 * 60 * 1000) } } });
    await db.oauthLoginCode.deleteMany({ where: { expiresAt: { lt: new Date(now.getTime() - 60 * 60 * 1000) } } });

    const state = randomBytes(32).toString("base64url");
    const codeVerifier = provider.usePkce ? randomBytes(48).toString("base64url") : null;
    const expiresAt = new Date(now.getTime() + STATE_TTL_MS);
    await db.oauthState.create({
      data: {
        stateHash: hashOpaqueToken(state),
        provider: provider.id,
        intent,
        userId,
        codeVerifier,
        expiresAt,
      },
    });

    const authorizationUrl = new URL(provider.authorizationUrl);
    authorizationUrl.searchParams.set("response_type", "code");
    authorizationUrl.searchParams.set("client_id", provider.clientId);
    authorizationUrl.searchParams.set("redirect_uri", resolveRedirectUri(provider, request));
    authorizationUrl.searchParams.set("scope", provider.scopes.join(" "));
    authorizationUrl.searchParams.set("state", state);
    if (codeVerifier) {
      authorizationUrl.searchParams.set("code_challenge", pkceChallenge(codeVerifier));
      authorizationUrl.searchParams.set("code_challenge_method", "S256");
    }
    return { authorizationUrl: authorizationUrl.toString(), expiresAt: expiresAt.toISOString() };
  });

  /** OAuth 回调：校验一次性 state，交换 token 并读取用户资料；仅做身份确认，不存储 Provider token。 */
  app.get("/v1/oauth/:provider/callback", async (request, reply) => {
    const params = request.params as { provider?: string };
    const query = request.query as { code?: string; state?: string; error?: string };
    const provider = findOAuthProvider(params.provider ?? "");
    if (!provider) return redirectWithError(request, reply, "oauth_not_configured");
    if (!query.state) return redirectWithError(request, reply, "invalid_state", provider.id);

    const stateRow = await db.oauthState.findUnique({ where: { stateHash: hashOpaqueToken(query.state) } });
    const now = new Date();
    if (
      !stateRow ||
      stateRow.provider !== provider.id ||
      stateRow.usedAt ||
      stateRow.expiresAt <= now ||
      (stateRow.intent !== "bind" && stateRow.intent !== "login")
    ) {
      return redirectWithError(request, reply, "invalid_state", provider.id);
    }
    const claimed = await db.oauthState.updateMany({
      where: { id: stateRow.id, usedAt: null },
      data: { usedAt: now },
    });
    if (claimed.count !== 1) return redirectWithError(request, reply, "invalid_state", provider.id);
    if (query.error || !query.code) return redirectWithError(request, reply, "access_denied", provider.id);

    const profile = await exchangeCodeForProfile(provider, request, query.code, stateRow.codeVerifier);
    if (!profile) return redirectWithError(request, reply, "userinfo_failed", provider.id);

    if (stateRow.intent === "bind") {
      if (!stateRow.userId) return redirectWithError(request, reply, "invalid_state", provider.id);
      const targetUser = await db.user.findUnique({ where: { id: stateRow.userId } });
      if (!targetUser || targetUser.deletedAt || targetUser.status !== "active") {
        return redirectWithError(request, reply, "account_unavailable", provider.id);
      }
      const existing = await db.authIdentity.findUnique({
        where: { provider_providerSubject: { provider: provider.id, providerSubject: profile.subject } },
      });
      if (existing && existing.userId !== stateRow.userId) {
        await recordAudit(db, {
          actorUserId: stateRow.userId,
          action: "oauth.bind",
          resourceType: "auth_identity",
          decision: "deny",
          detail: `provider=${provider.id};identity_conflict`,
        });
        return redirectWithError(request, reply, "identity_conflict", provider.id);
      }
      if (existing) {
        await db.authIdentity.update({
          where: { id: existing.id },
          data: { displayName: profile.displayName },
        });
      } else {
        await db.authIdentity.create({
          data: {
            userId: stateRow.userId,
            provider: provider.id,
            providerSubject: profile.subject,
            displayName: profile.displayName,
          },
        });
      }
      await recordAudit(db, {
        actorUserId: stateRow.userId,
        action: "oauth.bind",
        resourceType: "auth_identity",
        resourceId: existing?.id,
        detail: `provider=${provider.id}`,
      });
      return reply
        .code(302)
        .header("Location", webUrl(`?oauth=bound&provider=${encodeURIComponent(provider.id)}`))
        .header("Cache-Control", "no-store")
        .send();
    }

    const identity = await db.authIdentity.findUnique({
      where: { provider_providerSubject: { provider: provider.id, providerSubject: profile.subject } },
    });
    if (!identity) return redirectWithError(request, reply, "identity_not_bound", provider.id);
    const user = await db.user.findUnique({ where: { id: identity.userId } });
    if (!user || user.deletedAt || user.status !== "active") {
      return redirectWithError(request, reply, "account_unavailable", provider.id);
    }
    if (!consume(`oauth-login:${user.id}`, 30, 60 * 1000)) {
      return redirectWithError(request, reply, "rate_limited", provider.id);
    }
    const code = randomBytes(32).toString("base64url");
    await db.oauthLoginCode.create({
      data: {
        codeHash: hashOpaqueToken(code),
        userId: user.id,
        expiresAt: new Date(Date.now() + LOGIN_CODE_TTL_MS),
      },
    });
    await recordAudit(db, {
      actorUserId: user.id,
      action: "user.login",
      resourceType: "session",
      detail: `oauth:${provider.id}`,
    });
    // 一次性短期凭证放在 URL fragment 中，避免进入服务器访问日志或 Referer。
    return reply
      .code(302)
      .header("Location", webUrl(`#oauth_code=${encodeURIComponent(code)}`))
      .header("Cache-Control", "no-store")
      .send();
  });

  /** 用一次性短期凭证换取 MESH 会话（与密码登录相同的响应结构）。 */
  app.post("/v1/auth/oauth/exchange", async (request) => {
    if (!consume(`oauth-exchange:${request.ip}`, 60, 60 * 1000)) {
      throw new AppError(429, ERROR_CODES.RATE_LIMITED, "请求过于频繁，请稍后再试");
    }
    const body = (request.body ?? {}) as { code?: unknown };
    const code = typeof body.code === "string" ? body.code.trim() : "";
    if (!code || code.length > 256) {
      throw new AppError(400, ERROR_CODES.OAUTH_EXCHANGE_FAILED, "登录凭证无效或已过期");
    }
    const row = await db.oauthLoginCode.findUnique({ where: { codeHash: hashOpaqueToken(code) } });
    const now = new Date();
    if (!row || row.usedAt || row.expiresAt <= now) {
      throw new AppError(400, ERROR_CODES.OAUTH_EXCHANGE_FAILED, "登录凭证无效或已过期");
    }
    const claimed = await db.oauthLoginCode.updateMany({
      where: { id: row.id, usedAt: null },
      data: { usedAt: now },
    });
    if (claimed.count !== 1) {
      throw new AppError(400, ERROR_CODES.OAUTH_EXCHANGE_FAILED, "登录凭证无效或已过期");
    }
    const user = await db.user.findUnique({ where: { id: row.userId } });
    if (!user || user.deletedAt || user.status !== "active") {
      throw new AppError(400, ERROR_CODES.OAUTH_EXCHANGE_FAILED, "账号不可用");
    }
    const session = await createSession(user.id);
    await recordAudit(db, {
      actorUserId: user.id,
      action: "user.login",
      resourceType: "session",
      resourceId: session.sessionId,
      detail: "oauth_exchange",
    });
    return { token: session.token, user: publicSelf(user) };
  });

  app.get("/v1/me/identities", async (request) => {
    const auth = requireAuth(request);
    const identities = await db.authIdentity.findMany({
      where: { userId: auth.id },
      orderBy: { linkedAt: "asc" },
    });
    const labels = new Map(listOAuthProviders().map((provider) => [provider.id, provider.displayName]));
    const result: OAuthIdentityDTO[] = identities.map((identity) => ({
      id: identity.id,
      provider: identity.provider,
      providerLabel: labels.get(identity.provider) ?? identity.provider,
      displayName: identity.displayName,
      linkedAt: identity.linkedAt.toISOString(),
    }));
    return result;
  });

  app.delete("/v1/me/identities/:identityId", async (request) => {
    const auth = requireAuth(request);
    const params = request.params as { identityId?: string };
    const identity = await db.authIdentity.findUnique({ where: { id: params.identityId ?? "" } });
    if (!identity || identity.userId !== auth.id) {
      throw new AppError(404, ERROR_CODES.IDENTITY_NOT_FOUND, "登录身份不存在");
    }
    await db.authIdentity.delete({ where: { id: identity.id } });
    await recordAudit(db, {
      actorUserId: auth.id,
      action: "oauth.unlink",
      resourceType: "auth_identity",
      resourceId: identity.id,
      detail: `provider=${identity.provider}`,
    });
    return { ok: true };
  });
}
