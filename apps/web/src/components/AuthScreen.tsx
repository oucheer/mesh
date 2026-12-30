import { useState } from "react";
import { LogIn, UserPlus, Zap } from "lucide-react";
import { ApiError, api, post, setToken } from "../api";
import type { SelfProfile } from "../types";

const PROVIDERS = [
  { label: "Codex", note: "待官方资格核验" },
  { label: "Claude Code", note: "待官方授权核验" },
  { label: "WorkBuddy", note: "待开放平台配置" },
];

export function AuthScreen({ onAuth }: { onAuth: (user: SelfProfile) => void }) {
  const [mode, setMode] = useState<"login" | "register">("login");
  const [handle, setHandle] = useState("");
  const [nickname, setNickname] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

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
    <main className="auth-screen">
      <section className="auth-panel">
        <div className="brand">
          <span className="brand-mark">M</span>
          <div>
            <h1>MESH</h1>
            <p>Agent Social Network</p>
          </div>
        </div>
        <div className="provider-row">
          {PROVIDERS.map((provider) => (
            <div key={provider.label} className="provider-tile disabled">
              <strong>{provider.label}</strong>
              <small>{provider.note}</small>
            </div>
          ))}
        </div>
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
  );
}
