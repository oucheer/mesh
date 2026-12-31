import { createHash } from "node:crypto";
import { env } from "../env.js";

/**
 * Provider OAuth 登录身份配置（MESH_OAUTH_PROVIDERS，JSON 数组）。
 * 仅当部署方显式配置了官方应用的 client_id / client_secret 与授权端点后才会启用；
 * 未配置的 Provider 不会出现在登录方式列表，也不会伪造 OAuth 连接成功。
 * MESH 仅用 access_token 读取一次用户资料以确认身份（subject），不持久化任何 Provider token。
 */
export interface OAuthProviderConfig {
  id: string;
  displayName: string;
  authorizationUrl: string;
  tokenUrl: string;
  userInfoUrl: string;
  clientId: string;
  clientSecret: string;
  redirectUri?: string;
  scopes: string[];
  subjectField: string;
  nameField: string;
  usePkce: boolean;
  tokenAuth: "post" | "basic";
}

const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{1,31}$/;

function readString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function readHttpUrl(value: unknown): string | null {
  const raw = readString(value);
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:" ? raw : null;
  } catch {
    return null;
  }
}

function normalizeProvider(input: unknown): OAuthProviderConfig | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return null;
  const raw = input as Record<string, unknown>;
  const id = readString(raw.id);
  const displayName = readString(raw.displayName);
  const authorizationUrl = readHttpUrl(raw.authorizationUrl);
  const tokenUrl = readHttpUrl(raw.tokenUrl);
  const userInfoUrl = readHttpUrl(raw.userInfoUrl);
  const clientId = readString(raw.clientId);
  const clientSecret = readString(raw.clientSecret);
  if (
    !id ||
    !PROVIDER_ID_PATTERN.test(id) ||
    !displayName ||
    displayName.length > 60 ||
    !authorizationUrl ||
    !tokenUrl ||
    !userInfoUrl ||
    !clientId ||
    !clientSecret
  ) {
    return null;
  }
  const redirectUri = readHttpUrl(raw.redirectUri) ?? undefined;
  const scopesRaw = Array.isArray(raw.scopes) ? raw.scopes : ["openid", "profile"];
  const scopes = scopesRaw.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim());
  const subjectField = readString(raw.subjectField) ?? "sub";
  const nameField = readString(raw.nameField) ?? "name";
  const usePkce = raw.usePkce !== false;
  const tokenAuth = raw.tokenAuth === "basic" ? "basic" : "post";
  return {
    id,
    displayName,
    authorizationUrl,
    tokenUrl,
    userInfoUrl,
    clientId,
    clientSecret,
    redirectUri,
    scopes: scopes.length > 0 ? scopes : ["openid", "profile"],
    subjectField,
    nameField,
    usePkce,
    tokenAuth,
  };
}

/** 每次调用时读取环境变量，便于测试与热更新；非法条目被忽略（按未配置处理）。 */
export function listOAuthProviders(): OAuthProviderConfig[] {
  const raw = process.env.MESH_OAUTH_PROVIDERS;
  if (!raw?.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const providers: OAuthProviderConfig[] = [];
  for (const item of parsed) {
    const normalized = normalizeProvider(item);
    if (normalized && !providers.some((provider) => provider.id === normalized.id)) {
      providers.push(normalized);
    }
  }
  return providers;
}

export function findOAuthProvider(id: string): OAuthProviderConfig | null {
  return listOAuthProviders().find((provider) => provider.id === id) ?? null;
}

export function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

/** OAuth 回调地址：优先 Provider 显式配置，其次 MESH_API_PUBLIC_URL，最后按当前请求地址推导。 */
export function resolveRedirectUri(
  provider: OAuthProviderConfig,
  request: { protocol: string; headers: { host?: string } },
): string {
  if (provider.redirectUri) return provider.redirectUri;
  const base =
    env.apiPublicUrl.replace(/\/+$/, "") ||
    `${request.protocol}://${request.headers.host ?? "localhost"}`;
  return `${base}/v1/oauth/${provider.id}/callback`;
}
