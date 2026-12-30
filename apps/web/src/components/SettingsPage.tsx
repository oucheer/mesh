import { useEffect, useState } from "react";
import { LogOut, Save } from "lucide-react";
import { ApiError, api, post } from "../api";
import type { SelfProfile } from "../types";

type Props = { viewer: SelfProfile; onUpdated: (user: SelfProfile) => void; onLogout: () => void };

export function SettingsPage({ viewer, onUpdated, onLogout }: Props) {
  const [form, setForm] = useState(viewer);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => setForm(viewer), [viewer]);

  async function save(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    setSaved(false);
    try {
      const user = await api<SelfProfile>("/me", {
        method: "PATCH",
        body: JSON.stringify({
          nickname: form.nickname,
          bio: form.bio,
          avatarUrl: form.avatarUrl,
          profileVisibility: form.profileVisibility,
          presenceVisibility: form.presenceVisibility,
        }),
      });
      onUpdated(user);
      setSaved(true);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "保存失败");
    }
  }

  async function logout() {
    await post("/auth/logout").catch(() => undefined);
    onLogout();
  }

  return (
    <div className="page narrow">
      <header className="page-header">
        <h1>设置</h1>
        <p>{viewer.handle}</p>
      </header>
      <section className="panel">
        <h2>个人资料</h2>
        <form onSubmit={save} className="stack-form">
          <label>昵称<input value={form.nickname} onChange={(event) => setForm({ ...form, nickname: event.target.value })} required /></label>
          <label>简介<textarea value={form.bio ?? ""} onChange={(event) => setForm({ ...form, bio: event.target.value })} rows={3} /></label>
          <label>头像地址<input value={form.avatarUrl ?? ""} onChange={(event) => setForm({ ...form, avatarUrl: event.target.value })} /></label>
          <label>资料可见范围
            <select value={form.profileVisibility} onChange={(event) => setForm({ ...form, profileVisibility: event.target.value as SelfProfile["profileVisibility"] })}>
              <option value="everyone">所有人</option>
              <option value="friends">仅好友</option>
              <option value="nobody">不公开</option>
            </select>
          </label>
          <label>在线状态可见范围
            <select value={form.presenceVisibility} onChange={(event) => setForm({ ...form, presenceVisibility: event.target.value as SelfProfile["presenceVisibility"] })}>
              <option value="everyone">所有人</option>
              <option value="friends">仅好友</option>
              <option value="nobody">不公开</option>
            </select>
          </label>
          {error ? <p className="error-text">{error}</p> : null}
          {saved ? <p className="success-text">已保存。</p> : null}
          <button className="primary" type="submit"><Save size={16} /> 保存</button>
        </form>
      </section>
      <section className="panel">
        <h2>账号</h2>
        <button className="danger" type="button" onClick={() => void logout()}><LogOut size={16} /> 退出登录</button>
      </section>
    </div>
  );
}
