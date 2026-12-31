import { useCallback, useEffect, useState } from "react";
import { Bell, Download, FileClock, KeyRound, Laptop, Link2, LogOut, RefreshCw, Save, ShieldOff, Trash2, Webhook } from "lucide-react";
import { NOTIFICATION_TYPES } from "@mesh/contracts";
import { ApiError, api, downloadBlob, get, post, put } from "../api";
import {
  desktopNotificationPermission,
  disableDesktopNotifications,
  enableDesktopNotifications,
  isDesktopNotificationsEnabled,
} from "../desktopNotifications";
import type {
  ExportJobDTO,
  ExportJobListDTO,
  NotificationPreferencesDTO,
  NotificationType,
  OAuthIdentityDTO,
  OAuthProviderInfo,
  SelfProfile,
  SessionSummaryDTO,
  WebhookConfigDTO,
  WebhookUpdateResponse,
} from "../types";

type Props = {
  viewer: SelfProfile;
  onUpdated: (user: SelfProfile) => void;
  onLogout: () => void;
  notice?: string | null;
};

const NOTIFICATION_LABELS: Record<NotificationType, string> = {
  friend_request: "收到好友申请",
  friend_accepted: "好友申请被接受",
  friend_rejected: "好友申请被拒绝",
  task_approval_requested: "收到任务审批请求",
  task_confirmation_requested: "请确认高风险任务请求",
  task_approved: "任务请求被批准",
  task_rejected: "任务请求被拒绝",
  task_completed: "任务完成",
  task_failed: "任务失败",
  task_cancelled: "任务取消",
  task_expired: "任务过期",
  group_invited: "被邀请加入群聊",
  message_mention: "群聊中被 @ 提及",
  group_join_requested: "群聊入群申请",
  group_join_handled: "入群申请审批结果",
};

export function SettingsPage({ viewer, onUpdated, onLogout, notice }: Props) {
  const [form, setForm] = useState(viewer);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [sessions, setSessions] = useState<SessionSummaryDTO[]>([]);
  const [deletePassword, setDeletePassword] = useState("");
  const [prefs, setPrefs] = useState<NotificationPreferencesDTO | null>(null);
  const [prefsSaved, setPrefsSaved] = useState(false);
  const [prefsError, setPrefsError] = useState<string | null>(null);
  const [identities, setIdentities] = useState<OAuthIdentityDTO[]>([]);
  const [oauthProviders, setOauthProviders] = useState<OAuthProviderInfo[]>([]);
  const [identitiesLoaded, setIdentitiesLoaded] = useState(false);
  const [identityError, setIdentityError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportNotice, setExportNotice] = useState<string | null>(null);
  const [jobs, setJobs] = useState<ExportJobDTO[]>([]);
  const [webhookConfig, setWebhookConfig] = useState<WebhookConfigDTO | null>(null);
  const [webhookUrl, setWebhookUrl] = useState("");
  const [webhookEnabled, setWebhookEnabled] = useState(false);
  const [webhookSecret, setWebhookSecret] = useState<string | null>(null);
  const [webhookBusy, setWebhookBusy] = useState(false);
  const [webhookSaved, setWebhookSaved] = useState(false);
  const [webhookError, setWebhookError] = useState<string | null>(null);
  const [desktopPermission, setDesktopPermission] = useState<NotificationPermission | "unsupported">(
    () => desktopNotificationPermission(),
  );
  const [desktopEnabled, setDesktopEnabled] = useState<boolean>(
    () => isDesktopNotificationsEnabled() && desktopNotificationPermission() === "granted",
  );
  const [desktopError, setDesktopError] = useState<string | null>(null);

  useEffect(() => setForm(viewer), [viewer]);

  const loadSessions = useCallback(async () => {
    try {
      setSessions(await get<SessionSummaryDTO[]>("/me/sessions"));
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "会话列表加载失败");
    }
  }, []);

  const loadPrefs = useCallback(async () => {
    try {
      setPrefs(await get<NotificationPreferencesDTO>("/me/notification-preferences"));
    } catch (caught) {
      setPrefsError(caught instanceof ApiError ? caught.message : "通知偏好加载失败");
    }
  }, []);

  const loadIdentities = useCallback(async () => {
    try {
      const [identityList, providerList] = await Promise.all([
        get<OAuthIdentityDTO[]>("/me/identities"),
        get<{ providers: OAuthProviderInfo[] }>("/auth/providers"),
      ]);
      setIdentities(identityList);
      setOauthProviders(providerList.providers);
    } catch (caught) {
      setIdentityError(caught instanceof ApiError ? caught.message : "登录身份加载失败");
    } finally {
      setIdentitiesLoaded(true);
    }
  }, []);

  const loadWebhook = useCallback(async () => {
    try {
      const result = await get<{ config: WebhookConfigDTO }>("/me/notification-channels/webhook");
      setWebhookConfig(result.config);
      setWebhookUrl(result.config.url ?? "");
      setWebhookEnabled(result.config.enabled);
    } catch (caught) {
      setWebhookError(caught instanceof ApiError ? caught.message : "Webhook 配置加载失败");
    }
  }, []);

  const loadJobs = useCallback(async () => {
    try {
      const result = await get<ExportJobListDTO>("/exports?kind=personal");
      setJobs(result.items);
    } catch (caught) {
      setExportError(caught instanceof ApiError ? caught.message : "导出任务加载失败");
    }
  }, []);

  useEffect(() => {
    void loadSessions();
    void loadPrefs();
    void loadIdentities();
    void loadWebhook();
    void loadJobs();
  }, [loadSessions, loadPrefs, loadIdentities, loadWebhook, loadJobs]);

  async function bindIdentity(providerId: string) {
    setIdentityError(null);
    try {
      const result = await post<{ authorizationUrl: string }>(`/oauth/${providerId}/start`, { intent: "bind" });
      window.location.href = result.authorizationUrl;
    } catch (caught) {
      setIdentityError(caught instanceof ApiError ? caught.message : "第三方身份绑定发起失败");
    }
  }

  async function unlinkIdentity(identity: OAuthIdentityDTO) {
    if (!window.confirm(`解绑后将无法使用 ${identity.providerLabel} 登录该账号，仍可使用 MESH ID 与密码登录。确定继续？`)) return;
    setIdentityError(null);
    try {
      await api(`/me/identities/${identity.id}`, { method: "DELETE" });
      await loadIdentities();
    } catch (caught) {
      setIdentityError(caught instanceof ApiError ? caught.message : "解绑失败");
    }
  }

  async function savePrefs(event: React.FormEvent) {
    event.preventDefault();
    if (!prefs) return;
    setPrefsError(null);
    setPrefsSaved(false);
    try {
      const updated = await put<NotificationPreferencesDTO>("/me/notification-preferences", {
        socialEnabled: prefs.socialEnabled,
        tasksEnabled: prefs.tasksEnabled,
        mutedTypes: prefs.mutedTypes,
      });
      setPrefs(updated);
      setPrefsSaved(true);
    } catch (caught) {
      setPrefsError(caught instanceof ApiError ? caught.message : "通知偏好保存失败");
    }
  }

  function toggleMutedType(type: NotificationType) {
    if (!prefs) return;
    setPrefs({
      ...prefs,
      mutedTypes: prefs.mutedTypes.includes(type)
        ? prefs.mutedTypes.filter((item) => item !== type)
        : [...prefs.mutedTypes, type],
    });
  }

  async function toggleDesktopNotifications(next: boolean) {
    setDesktopError(null);
    if (!next) {
      disableDesktopNotifications();
      setDesktopEnabled(false);
      return;
    }
    const result = await enableDesktopNotifications();
    setDesktopPermission(result);
    if (result === "granted") {
      setDesktopEnabled(true);
    } else if (result === "unsupported") {
      setDesktopError("当前浏览器不支持桌面通知。");
    } else if (result === "denied") {
      setDesktopError("桌面通知权限已被浏览器拒绝，请在浏览器站点设置中重新允许。");
    }
  }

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
          friendRequestPolicy: form.friendRequestPolicy,
        }),
      });
      onUpdated(user);
      setSaved(true);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "保存失败");
    }
  }

  async function saveWebhook(event: React.FormEvent) {
    event.preventDefault();
    setWebhookError(null);
    setWebhookSaved(false);
    setWebhookBusy(true);
    try {
      const result = await put<WebhookUpdateResponse>("/me/notification-channels/webhook", {
        url: webhookUrl,
        enabled: webhookEnabled,
      });
      setWebhookConfig(result.config);
      setWebhookSecret(result.secret);
      setWebhookSaved(true);
      setWebhookUrl(result.config.url ?? "");
      setWebhookEnabled(result.config.enabled);
      await loadPrefs();
    } catch (caught) {
      setWebhookError(caught instanceof ApiError ? caught.message : "Webhook 保存失败");
    } finally {
      setWebhookBusy(false);
    }
  }

  async function rotateWebhookSecret() {
    if (!window.confirm("轮换后旧签名密钥立即失效，接收端需要更新为新密钥。确定继续？")) return;
    setWebhookError(null);
    setWebhookBusy(true);
    try {
      const result = await put<WebhookUpdateResponse>("/me/notification-channels/webhook", {
        rotateSecret: true,
      });
      setWebhookConfig(result.config);
      setWebhookSecret(result.secret);
      setWebhookSaved(true);
    } catch (caught) {
      setWebhookError(caught instanceof ApiError ? caught.message : "密钥轮换失败");
    } finally {
      setWebhookBusy(false);
    }
  }

  async function exportData() {
    setExportError(null);
    setExportNotice(null);
    setExporting(true);
    try {
      await downloadBlob("/me/export", `mesh-export-${viewer.handle}.json`);
    } catch (caught) {
      setExportError(caught instanceof ApiError ? caught.message : "数据导出失败");
    } finally {
      setExporting(false);
    }
  }

  async function createExportJob() {
    setExportError(null);
    setExportNotice(null);
    setExporting(true);
    try {
      let job = await post<ExportJobDTO>("/exports", { kind: "personal" });
      for (let attempt = 0; attempt < 40 && (job.status === "queued" || job.status === "processing"); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 400));
        job = await get<ExportJobDTO>(`/exports/${job.id}`);
      }
      setExportNotice(job.status === "completed" ? "后台导出完成，可在下方下载。" : "后台导出任务已创建，请稍后刷新。");
      await loadJobs();
    } catch (caught) {
      setExportError(caught instanceof ApiError ? caught.message : "创建后台导出任务失败");
    } finally {
      setExporting(false);
    }
  }

  async function downloadExportJob(job: ExportJobDTO) {
    setExportError(null);
    try {
      await downloadBlob(`/exports/${job.id}/download`, job.fileName ?? `mesh-export-${job.id}.json`);
    } catch (caught) {
      setExportError(caught instanceof ApiError ? caught.message : "下载导出结果失败");
    }
  }

  async function logout() {
    await post("/auth/logout").catch(() => undefined);
    onLogout();
  }

  async function revokeSession(session: SessionSummaryDTO) {
    if (!window.confirm(session.current ? "撤销当前会话会立即退出登录，确定继续？" : "撤销后该会话将无法继续访问 MESH，确定继续？")) return;
    setError(null);
    try {
      await api(`/me/sessions/${session.id}`, { method: "DELETE" });
      if (session.current) {
        onLogout();
        return;
      }
      await loadSessions();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "撤销失败");
    }
  }

  async function deleteAccount(event: React.FormEvent) {
    event.preventDefault();
    if (!deletePassword) return;
    if (!window.confirm("注销账号将撤销所有设备与授权、删除好友关系并匿名化个人资料，且不可恢复。确定继续？")) return;
    setError(null);
    try {
      await api("/me", { method: "DELETE", body: JSON.stringify({ password: deletePassword }) });
      onLogout();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "注销失败");
    }
  }

  return (
    <div className="page narrow">
      <header className="page-header">
        <h1>设置</h1>
        <p>{viewer.handle}</p>
      </header>
      {error ? <p className="error-text">{error}</p> : null}
      <section className="panel">
        <h2>个人资料</h2>
        <form onSubmit={save} className="stack-form">
          <label>昵称<input value={form.nickname} onChange={(event) => setForm({ ...form, nickname: event.target.value })} required /></label>
          <label>简介<textarea value={form.bio ?? ""} onChange={(event) => setForm({ ...form, bio: event.target.value })} rows={3} /></label>
          <label>头像地址<input value={form.avatarUrl ?? ""} onChange={(event) => setForm({ ...form, avatarUrl: event.target.value })} /></label>
          <label>资料可见范围（谁可以通过 MESH ID 搜索到我）
            <select value={form.profileVisibility} onChange={(event) => setForm({ ...form, profileVisibility: event.target.value as SelfProfile["profileVisibility"] })}>
              <option value="everyone">所有人</option>
              <option value="friends">仅好友</option>
              <option value="nobody">不公开（搜索结果不可见）</option>
            </select>
          </label>
          <label>在线状态可见范围
            <select value={form.presenceVisibility} onChange={(event) => setForm({ ...form, presenceVisibility: event.target.value as SelfProfile["presenceVisibility"] })}>
              <option value="everyone">所有人</option>
              <option value="friends">仅好友（非好友只能看到离线）</option>
              <option value="nobody">不公开（所有人不可见）</option>
            </select>
          </label>
          <label>谁可以向我发送好友申请
            <select value={form.friendRequestPolicy} onChange={(event) => setForm({ ...form, friendRequestPolicy: event.target.value as SelfProfile["friendRequestPolicy"] })}>
              <option value="everyone">所有人</option>
              <option value="mutual">仅与我有共同好友的人</option>
              <option value="nobody">关闭（不接受新的好友申请）</option>
            </select>
          </label>
          {saved ? <p className="success-text">已保存。</p> : null}
          <button className="primary" type="submit"><Save size={16} /> 保存</button>
        </form>
      </section>
      <section className="panel">
        <h2><Bell size={16} /> 通知偏好</h2>
        <p className="muted">站内通知为首要渠道；关闭某个类别或静音具体类型后，对应事件不会再写入站内通知（任务中心与安全日志仍会保留真实记录）。</p>
        {prefsError ? <p className="error-text">{prefsError}</p> : null}
        {prefs ? (
          <form className="stack-form" onSubmit={savePrefs}>
            <div className="checkbox-row">
              <label className="check-label">
                <input
                  type="checkbox"
                  checked={prefs.socialEnabled}
                  onChange={(event) => setPrefs({ ...prefs, socialEnabled: event.target.checked })}
                />
                社交通知（好友申请、接受、拒绝）
              </label>
              <label className="check-label">
                <input
                  type="checkbox"
                  checked={prefs.tasksEnabled}
                  onChange={(event) => setPrefs({ ...prefs, tasksEnabled: event.target.checked })}
                />
                任务通知（审批请求、批准、拒绝、完成、失败、取消、过期）
              </label>
            </div>
            <div>
              <p className="muted">静音具体通知类型（不影响另一类别开关）：</p>
              <div className="checkbox-row">
                {NOTIFICATION_TYPES.map((type) => (
                  <label className="check-label" key={type}>
                    <input
                      type="checkbox"
                      checked={prefs.mutedTypes.includes(type)}
                      onChange={() => toggleMutedType(type)}
                    />
                    {NOTIFICATION_LABELS[type]}
                  </label>
                ))}
              </div>
            </div>
            <div className="channel-row">
              <span className="muted">通知渠道：</span>
              <span className="status-pill status-completed">站内 已启用</span>
              <span className={desktopEnabled ? "status-pill status-completed" : "status-pill"}>
                桌面 {desktopEnabled ? "已启用" : "未启用"}
              </span>
              <span className="status-pill">邮件 未开放</span>
              <span className="status-pill">推送 未开放</span>
              <span className={prefs.channels.webhook ? "status-pill status-completed" : "status-pill"}>
                Webhook {prefs.channels.webhook ? "已启用" : "未配置"}
              </span>
            </div>
            <div className="desktop-channel">
              <div className="desktop-channel-copy">
                <strong><Laptop size={15} /> 浏览器桌面通知</strong>
                <small>
                  开启后，即使切换到其他标签页，也会通过浏览器系统通知收到新的好友申请与任务动态。
                  需要授权浏览器通知权限；仅保存在当前浏览器，不会上传到服务器。
                </small>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={desktopEnabled}
                aria-label="浏览器桌面通知"
                className={desktopEnabled ? "switch on" : "switch"}
                disabled={desktopPermission === "unsupported"}
                onClick={() => void toggleDesktopNotifications(!desktopEnabled)}
              >
                <span />
              </button>
            </div>
            {desktopError ? <p className="error-text">{desktopError}</p> : null}
            {prefsSaved ? <p className="success-text">通知偏好已保存。</p> : null}
            <button className="primary" type="submit"><Save size={16} /> 保存通知偏好</button>
          </form>
        ) : !prefsError ? <p className="empty">正在加载通知偏好。</p> : null}
      </section>
      <section className="panel">
        <h2><Webhook size={16} /> 通知 Webhook</h2>
        <p className="muted">
          站内通知写入后，会以 POST JSON 推送到你配置的 HTTPS 地址（仅 https；拒绝内网/回环地址以防 SSRF）。
          请求头包含 <code>X-Mesh-Event-Id</code>、<code>X-Mesh-Timestamp</code> 与
          <code>X-Mesh-Signature</code>（<code>sha256=HMAC-SHA256(secret, timestamp + "." + body)</code>）。
          投递失败会在 30 秒、2 分钟后最多重试 3 次；被通知偏好过滤的事件不会触发 Webhook。
        </p>
        {webhookError ? <p className="error-text">{webhookError}</p> : null}
        {webhookSecret ? (
          <div className="panel-inline">
            <p className="error-text">签名密钥仅显示这一次，请立即保存；关闭后无法再次查看。</p>
            <code className="secret-code">{webhookSecret}</code>
          </div>
        ) : null}
        {webhookConfig ? (
          <form className="stack-form" onSubmit={saveWebhook}>
            <label>
              Webhook URL
              <input
                value={webhookUrl}
                onChange={(event) => setWebhookUrl(event.target.value)}
                placeholder="https://example.com/mesh/webhook"
              />
            </label>
            <label className="check-label">
              <input
                type="checkbox"
                checked={webhookEnabled}
                onChange={(event) => setWebhookEnabled(event.target.checked)}
              />
              启用 Webhook 推送
            </label>
            <div className="channel-row">
              <span className="muted">
                当前状态：{webhookConfig.hasSecret ? "已生成签名密钥" : "尚未生成密钥"}
              </span>
              {webhookConfig.hasSecret ? (
                <span className="status-pill">密钥已加密保存</span>
              ) : null}
            </div>
            {webhookSaved ? <p className="success-text">Webhook 配置已保存。</p> : null}
            <div className="channel-row">
              <button className="primary" type="submit" disabled={webhookBusy}>
                <Save size={16} /> {webhookBusy ? "正在保存…" : "保存 Webhook 配置"}
              </button>
              {webhookConfig.hasSecret ? (
                <button className="ghost" type="button" disabled={webhookBusy} onClick={() => void rotateWebhookSecret()}>
                  <RefreshCw size={16} /> 轮换签名密钥
                </button>
              ) : null}
            </div>
          </form>
        ) : !webhookError ? <p className="empty">正在加载 Webhook 配置。</p> : null}
      </section>
      <section className="panel">
        <h2><Link2 size={16} /> 登录身份（第三方 OAuth）</h2>
        <p className="muted">
          第三方登录仅用于确认身份，不存储 Provider 的访问令牌；通过 OAuth 登录需先在此绑定。
          本地 Agent 接入仍由本机 Gateway 完成，与第三方登录授权无关。
        </p>
        {notice ? <p className="success-text">{notice}</p> : null}
        {identityError ? <p className="error-text">{identityError}</p> : null}
        <h3>已绑定身份</h3>
        {!identitiesLoaded ? (
          <p className="empty">正在加载登录身份。</p>
        ) : identities.length === 0 ? (
          <p className="empty">尚未绑定任何第三方登录身份。</p>
        ) : (
          identities.map((identity) => (
            <div key={identity.id} className="result-row">
              <div>
                <strong>{identity.providerLabel}{identity.displayName ? ` · ${identity.displayName}` : ""}</strong>
                <small>绑定于 {new Date(identity.linkedAt).toLocaleString()}</small>
              </div>
              <button className="danger" type="button" onClick={() => void unlinkIdentity(identity)}>
                <ShieldOff size={16} /> 解绑
              </button>
            </div>
          ))
        )}
        <h3>可绑定的 Provider</h3>
        {oauthProviders.length === 0 ? (
          <p className="empty">
            当前未配置第三方登录 Provider。需在服务端 <code>MESH_OAUTH_PROVIDERS</code> 中配置官方应用的客户端凭证与授权端点后启用。
          </p>
        ) : (
          <div className="checkbox-row">
            {oauthProviders.map((provider) => {
              const bound = identities.some((identity) => identity.provider === provider.id);
              return (
                <button
                  key={provider.id}
                  className="ghost"
                  type="button"
                  disabled={bound}
                  onClick={() => void bindIdentity(provider.id)}
                >
                  <KeyRound size={14} /> {bound ? `${provider.displayName} 已绑定` : `绑定 ${provider.displayName}`}
                </button>
              );
            })}
          </div>
        )}
      </section>
      <section className="panel">
        <h2>安全与会话</h2>
        <p className="muted">以下为当前有效的登录会话。撤销后对应会话的访问令牌立即失效。</p>
        {sessions.length === 0 ? <p className="empty">没有有效会话。</p> : sessions.map((session) => (
          <div key={session.id} className="result-row">
            <div>
              <strong>{session.current ? "当前会话" : "其他会话"}</strong>
              <small>创建于 {new Date(session.createdAt).toLocaleString()} · 有效期至 {new Date(session.expiresAt).toLocaleString()}</small>
            </div>
            <button className="danger" type="button" onClick={() => void revokeSession(session)}>
              <ShieldOff size={16} /> 撤销
            </button>
          </div>
        ))}
      </section>
      <section className="panel">
        <h2><Download size={16} /> 个人数据</h2>
        <p className="muted">
          导出当前账号的资料、隐私设置、好友、会话消息、Agent 与任务记录、通知和安全日志（JSON 格式）。
          导出内容不包含密码、登录令牌、设备凭证或存储内部路径。
        </p>
        <p className="muted">
          数据量较大时建议创建后台导出任务：任务在服务器后台生成 JSON，完成后 24 小时内仅本人可下载。
        </p>
        {exportError ? <p className="error-text">{exportError}</p> : null}
        {exportNotice ? <p className="success-text">{exportNotice}</p> : null}
        <div className="channel-row">
          <button className="ghost" type="button" disabled={exporting} onClick={() => void exportData()}>
            <Download size={16} /> {exporting ? "正在准备导出…" : "导出我的数据（JSON）"}
          </button>
          <button className="ghost" type="button" disabled={exporting} onClick={() => void createExportJob()}>
            <FileClock size={16} /> 创建后台导出任务
          </button>
          <button className="ghost small" type="button" onClick={() => void loadJobs()}>
            <RefreshCw size={14} /> 刷新任务
          </button>
        </div>
        {jobs.length === 0 ? <p className="empty">暂无后台导出任务。</p> : null}
        {jobs.map((job) => (
          <div key={job.id} className="result-row">
            <div>
              <strong>
                {job.status === "completed" ? "导出完成" : job.status === "failed" ? `导出失败${job.errorCode ? `（${job.errorCode}）` : ""}` : job.status === "processing" ? "处理中" : "排队中"}
              </strong>
              <small>
                创建于 {new Date(job.createdAt).toLocaleString()}
                {job.sizeBytes !== null ? ` · ${Math.max(1, Math.round(job.sizeBytes / 1024))} KB` : ""}
                {job.expiresAt ? ` · 有效至 ${new Date(job.expiresAt).toLocaleString()}` : ""}
              </small>
            </div>
            {job.status === "completed" ? (
              <button className="ghost small" type="button" onClick={() => void downloadExportJob(job)}>
                <Download size={14} /> 下载 JSON
              </button>
            ) : null}
          </div>
        ))}
      </section>
      <section className="panel">
        <h2>账号</h2>
        <button className="danger" type="button" onClick={() => void logout()}><LogOut size={16} /> 退出登录</button>
      </section>
      <section className="panel danger-zone">
        <h2><Trash2 size={16} /> 注销账号</h2>
        <p className="muted">
          注销后会立即撤销全部设备凭证、任务和 Agent 分享，删除好友关系与通知，并将个人资料匿名化；该操作不可恢复。
        </p>
        <form className="stack-form" onSubmit={deleteAccount}>
          <label>
            输入登录密码确认
            <input type="password" value={deletePassword} onChange={(event) => setDeletePassword(event.target.value)} placeholder="当前登录密码" />
          </label>
          <button className="danger" type="submit" disabled={!deletePassword}><Trash2 size={16} /> 永久注销账号</button>
        </form>
      </section>
    </div>
  );
}
