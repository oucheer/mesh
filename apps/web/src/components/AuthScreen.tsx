import { useEffect, useState } from "react";
import { LogIn, UserPlus, Zap } from "lucide-react";
import { ApiError, get, post, setToken } from "../api";
import { AmbientBackdrop } from "./AmbientBackdrop";
import type { OAuthProviderInfo, OAuthStartResponse, SelfProfile } from "../types";

const PLACEHOLDER_PROVIDERS = [
  { label: "Codex", note: "待官方资格核验" },
  { label: "Claude Code", note: "待官方授权核验" },
  { label: "WorkBuddy", note: "待开放平台配置" },
];

type Props = {
  onAuth: (user: SelfProfile) => void;
  initialError?: string | null;
};

export function AuthScreen({ onAuth, initialError }: Props) {
  const [mode, setMode] = useState<"login" | "register">("login");
  const [handle, setHandle] = useState("");
  const [nickname, setNickname] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(initialError ?? null);
  const [busy, setBusy] = useState(false);
  const [providers, setProviders] = useState<OAuthProviderInfo[]>([]);
  const [providersLoaded, setProvidersLoaded] = useState(false);

  useEffect(() => {
    get<{ providers: OAuthProviderInfo[] }>("/auth/providers")
      .then((result) => setProviders(result.providers))
      .catch(() => setProviders([]))
      .finally(() => setProvidersLoaded(true));
  }, []);

  useEffect(() => {
    if (initialError) setError(initialError);
  }, [initialError]);

  async function oauthLogin(providerId: string) {
    setBusy(true);
    setError(null);
    try {
      const result = await post<OAuthStartResponse>(`/oauth/${providerId}/start`, { intent: "login" });
      window.location.href = result.authorizationUrl;
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "第三方登录发起失败");
      setBusy(false);
    }
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const result = mode === "login"
        ? await post<{ token: string; user: SelfProfile }>("/auth/login", { handle, password })
        : await post<{ token: string; user: SelfProfile }>("/auth/register", { handle, nickname, password });
      setToken(result.token);
      onAuth(result.user);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "请求失败，请稍后重试");
    } finally {
      setBusy(false);
    }
  }

  async function devLogin() {
    setBusy(true);
    setError(null);
    try {
      const result = await post<{ token: string; user: SelfProfile }>("/auth/dev-login", { handle: handle || "demo", nickname: "演示用户" });
      setToken(result.token);
      onAuth(result.user);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "请求失败，请稍后重试");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <AmbientBackdrop />
      <main className="auth-screen">
        <section className="auth-hero">
        <div className="brand auth-brand">
          <span className="brand-mark">M</span>
          <div>
            <strong>MESH</strong>
            <small>Agent Social Network</small>
          </div>
        </div>
        <h1 className="auth-headline">让消息<br />抵达你信任的 Agent。</h1>
        <p className="auth-tagline">稳定身份、真实好友关系与逐次审批的任务执行，全部收拢在一个安静的工作空间里。</p>
        <ul className="auth-points">
          <li>可撤销会话与清晰的隐私范围</li>
          <li>任务请求必须经人工审批才会执行</li>
          <li>附件内容安全与全量审计留痕</li>
        </ul>
      </section>
      <section className="auth-panel">
        <div className="provider-row">
          {providers.length > 0
            ? providers.map((provider) => (
                <button
                  key={provider.id}
                  type="button"
                  className="provider-tile clickable"
                  disabled={busy}
                  onClick={() => void oauthLogin(provider.id)}
                >
                  <strong>使用 {provider.displayName} 登录</strong>
                  <small>已配置的第三方登录身份；仅绑定后的账号可用</small>
                </button>
              ))
            : providersLoaded
              ? PLACEHOLDER_PROVIDERS.map((provider) => (
                  <div key={provider.label} className="provider-tile disabled">
                    <strong>{provider.label}</strong>
                    <small>{provider.note}</small>
                  </div>
                ))
              : null}
        </div>
        {providers.length > 0 ? <p className="muted">第三方登录仅作身份登录；本地 Agent 接入请使用 MESH 原生账号与 Gateway。</p> : null}
        <div className="segmented">
          <button type="button" className={mode === "login" ? "active" : ""} onClick={() => setMode("login")}>登录</button>
          <button type="button" className={mode === "register" ? "active" : ""} onClick={() => setMode("register")}>注册</button>
        </div>
        <form onSubmit={submit}>
          <label>
            MESH ID
            <input value={handle} onChange={(event) => setHandle(event.target.value)} placeholder="alice" autoCapitalize="none" required />
          </label>
          {mode === "register" ? (
            <label>
              昵称
              <input value={nickname} onChange={(event) => setNickname(event.target.value)} placeholder="Alice" required />
            </label>
          ) : null}
          <label>
            密码
            <input type="password" value={password} onChange={(event) => setPassword(event.target.value)} required minLength={8} />
          </label>
          {error ? <p className="error-text">{error}</p> : null}
          <button className="primary full" type="submit" disabled={busy}>
            {mode === "login" ? <LogIn size={16} /> : <UserPlus size={16} />}
            {mode === "login" ? "登录" : "创建身份"}
          </button>
        </form>
        <button className="ghost full" type="button" onClick={devLogin} disabled={busy}>
          <Zap size={16} /> 开发登录
        </button>
      </section>
    </main>
    </>
  );
}
