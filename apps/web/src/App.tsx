import { useEffect, useMemo, useRef, useState } from "react";
import {
  Bell,
  Bot,
  ListTodo,
  MessageSquare,
  ScrollText,
  Search,
  Settings,
  ShieldCheck,
  Users,
} from "lucide-react";
import type { ClientEvent } from "@mesh/contracts";
import { ApiError, api, clearToken, getToken, post, setToken } from "./api";
import { isDesktopNotificationsEnabled, showDesktopNotification } from "./desktopNotifications";
import { AuthScreen } from "./components/AuthScreen";
import { ChatPage } from "./components/ChatPage";
import { FriendsPage } from "./components/FriendsPage";
import { AgentsPage } from "./components/AgentsPage";
import { SettingsPage } from "./components/SettingsPage";
import { TasksPage } from "./components/TasksPage";
import { NotificationsPage } from "./components/NotificationsPage";
import { AuditPage } from "./components/AuditPage";
import { AdminAuditPage } from "./components/AdminAuditPage";
import { CommandPalette, type PaletteCommand } from "./components/CommandPalette";
import { AmbientBackdrop } from "./components/AmbientBackdrop";
import type { NotificationListDTO, SelfProfile } from "./types";

type View = "chat" | "friends" | "agents" | "tasks" | "notifications" | "audit" | "admin" | "settings";

const OAUTH_ERROR_MESSAGES: Record<string, string> = {
  oauth_not_configured: "该第三方登录方式未配置。",
  invalid_state: "授权请求已失效或被重复使用，请重新发起。",
  access_denied: "已取消第三方授权。",
  token_exchange_failed: "第三方登录凭证交换失败，请稍后重试。",
  userinfo_failed: "无法获取第三方账号资料，请稍后重试。",
  identity_conflict: "该第三方账号已绑定到其他 MESH 用户，无法重复绑定。",
  identity_not_bound: "该第三方账号尚未绑定任何 MESH 账号，请先登录后绑定。",
  account_unavailable: "对应 MESH 账号不可用。",
  rate_limited: "操作过于频繁，请稍后再试。",
};

export function App() {
  const [viewer, setViewer] = useState<SelfProfile | null>(null);
  const [loading, setLoading] = useState(true);
  const [view, setView] = useState<View>(() =>
    new URLSearchParams(window.location.search).has("bindDevice") ? "agents" : "chat",
  );
  const [incoming, setIncoming] = useState<ClientEvent | null>(null);
  const [requestedConversationId, setRequestedConversationId] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);
  const [unreadNotifications, setUnreadNotifications] = useState(0);
  const [authMessage, setAuthMessage] = useState<string | null>(null);
  const [settingsNotice, setSettingsNotice] = useState<string | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const socketRef = useRef<WebSocket | null>(null);
  const unreadCountRef = useRef<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function bootstrap() {
      const url = new URL(window.location.href);
      const hashParams = new URLSearchParams(url.hash.replace(/^#/, ""));
      const oauthCode = hashParams.get("oauth_code");
      const oauthError = url.searchParams.get("oauth_error");
      const oauthBound = url.searchParams.get("oauth") === "bound";
      let message: string | null = null;
      if (oauthError) message = OAUTH_ERROR_MESSAGES[oauthError] ?? "第三方登录失败，请稍后重试。";
      if (oauthError || url.searchParams.has("oauth")) {
        window.history.replaceState(null, "", url.pathname);
      }
      if (oauthBound) {
        setView("settings");
        setSettingsNotice("第三方登录身份已绑定。");
      }
      if (oauthCode) {
        window.history.replaceState(null, "", url.pathname);
        try {
          const result = await post<{ token: string; user: SelfProfile }>("/auth/oauth/exchange", {
            code: oauthCode,
          });
          setToken(result.token);
          if (!cancelled) {
            setViewer(result.user);
            setLoading(false);
          }
          return;
        } catch (caught) {
          message = caught instanceof ApiError ? caught.message : "第三方登录失败，请稍后重试。";
        }
      }
      if (message) setAuthMessage(message);
      if (!getToken()) {
        if (!cancelled) setLoading(false);
        return;
      }
      try {
        const me = await api<SelfProfile>("/me");
        if (!cancelled) setViewer(me);
      } catch {
        clearToken();
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    void bootstrap();
    return () => {
      cancelled = true;
    };
  }, []);

  /** ⌘K / Ctrl+K 唤起快速跳转。 */
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setPaletteOpen((open) => !open);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    if (!viewer) {
      unreadCountRef.current = null;
      return;
    }
    api<NotificationListDTO>("/notifications?limit=1")
      .then((result) => {
        unreadCountRef.current = result.unreadCount;
        setUnreadNotifications(result.unreadCount);
      })
      .catch(() => undefined);
  }, [viewer?.id]);

  useEffect(() => {
    if (incoming?.kind !== "notifications.updated" || !viewer) return;
    api<NotificationListDTO>("/notifications?limit=5")
      .then((result) => {
        const previous = unreadCountRef.current;
        unreadCountRef.current = result.unreadCount;
        setUnreadNotifications(result.unreadCount);
        if (previous !== null && result.unreadCount > previous) {
          const fresh = result.items.find((item) => !item.readAt);
          if (fresh) {
            showDesktopNotification(fresh.title, fresh.body ?? undefined, {
              tag: fresh.id,
              onClick: () => setView("notifications"),
            });
          }
        }
      })
      .catch(() => undefined);
  }, [incoming, viewer]);

  useEffect(() => {
    if (!viewer) return;
    const token = getToken();
    if (!token) return;
    const protocol = window.location.protocol === "https:" ? "wss" : "ws";
    const socket = new WebSocket(`${protocol}://${window.location.host}/v1/ws?token=${encodeURIComponent(token)}`);
    socketRef.current = socket;
    socket.onopen = () => setConnected(true);
    socket.onmessage = (event) => {
      try {
        setIncoming(JSON.parse(event.data) as ClientEvent);
      } catch {
        // 忽略无法解析的帧
      }
    };
    socket.onclose = () => setConnected(false);
    return () => {
      socket.onclose = null;
      socket.close();
      socketRef.current = null;
    };
  }, [viewer?.id]);

  function logout() {
    clearToken();
    setViewer(null);
    setView("chat");
  }

  const navItems = useMemo(() => {
    const items: Array<{
      id: View;
      label: string;
      icon: typeof MessageSquare;
      group: string;
      badge?: number;
      keywords?: string;
    }> = [
      { id: "chat", label: "会话", icon: MessageSquare, group: "沟通", keywords: "聊天 消息 搜索 chat" },
      { id: "friends", label: "好友", icon: Users, group: "沟通", keywords: "好友 申请 拉黑 friends" },
      { id: "notifications", label: "通知", icon: Bell, group: "沟通", badge: unreadNotifications, keywords: "通知 未读 notifications" },
      { id: "agents", label: "Agent", icon: Bot, group: "自动化", keywords: "agent 设备 gateway 本地 发现 绑定 配对 审批策略" },
      { id: "tasks", label: "任务", icon: ListTodo, group: "自动化", keywords: "任务 审批 重试 产物 tasks" },
      { id: "audit", label: "安全日志", icon: ScrollText, group: "安全", keywords: "审计 日志 安全 audit" },
      ...(viewer?.role === "admin"
        ? [{ id: "admin" as const, label: "管理审计", icon: ShieldCheck, group: "安全", keywords: "管理员 全量审计 导出 保留" }]
        : []),
      { id: "settings", label: "设置", icon: Settings, group: "账户", keywords: "设置 资料 通知 webhook 导出 会话" },
    ];
    return items;
  }, [unreadNotifications, viewer?.role]);

  const paletteCommands = useMemo<PaletteCommand[]>(
    () =>
      navItems.map((item) => ({
        id: `nav-${item.id}`,
        label: `前往 ${item.label}`,
        hint: item.group,
        icon: item.icon,
        keywords: item.keywords,
        run: () => setView(item.id),
      })),
    [navItems],
  );

  if (loading) {
    return (
      <>
        <AmbientBackdrop />
        <main className="loading-screen">
          <span className="brand-mark loading-mark">M</span>
          <span>正在加载</span>
        </main>
      </>
    );
  }
  if (!viewer) {
    return <AuthScreen onAuth={(user) => { setAuthMessage(null); setViewer(user); }} initialError={authMessage} />;
  }

  return (
    <>
      <AmbientBackdrop />
      <div className="app-shell">
        <aside className="sidebar">
          <div className="brand compact">
            <span className="brand-mark">M</span>
            <div>
              <strong>MESH</strong>
              <small>Agent Social Network</small>
            </div>
          </div>
          <button className="palette-trigger" type="button" onClick={() => setPaletteOpen(true)}>
            <Search size={15} /> 搜索或跳转 <kbd>⌘K</kbd>
          </button>
          <nav>
            {navItems.map((item, index) => {
              const Icon = item.icon;
              const previousGroup = index > 0 ? navItems[index - 1]!.group : null;
              return (
                <div key={item.id} style={{ display: "contents" }}>
                  {item.group !== previousGroup ? (
                    <span className="nav-section-label">{item.group}</span>
                  ) : null}
                  <button
                    type="button"
                    className={view === item.id ? "nav-item active" : "nav-item"}
                    aria-current={view === item.id ? "page" : undefined}
                    onClick={() => setView(item.id)}
                  >
                    <Icon size={18} /> {item.label}
                    {item.badge ? <span className="badge nav-badge">{item.badge}</span> : null}
                  </button>
                </div>
              );
            })}
          </nav>
          <footer className="sidebar-footer">
            <div className="sidebar-user">
              <span className="avatar">{viewer.nickname.slice(0, 1)}</span>
              <div>
                <strong>{viewer.nickname}</strong>
                <small>@{viewer.handle}</small>
              </div>
            </div>
            <div className={connected ? "connection online" : "connection"}>
              <span className={connected ? "dot online" : "dot"} />
              {connected ? "实时连接已建立" : "实时连接离线"}
            </div>
          </footer>
        </aside>
        <main className="content">
          <div className="view-stage" key={view}>
            {view === "chat" ? (
              <ChatPage
                viewer={viewer}
                incoming={incoming}
                requestedConversationId={requestedConversationId}
                onConversationOpened={() => setRequestedConversationId(null)}
              />
            ) : null}
            {view === "friends" ? (
              <FriendsPage
                incoming={incoming}
                onOpenConversation={(conversationId) => {
                  setRequestedConversationId(conversationId);
                  setView("chat");
                }}
              />
            ) : null}
            {view === "agents" ? <AgentsPage incoming={incoming} /> : null}
            {view === "tasks" ? <TasksPage viewer={viewer} incoming={incoming} /> : null}
            {view === "notifications" ? (
              <NotificationsPage incoming={incoming} onUnreadChange={setUnreadNotifications} />
            ) : null}
            {view === "audit" ? <AuditPage /> : null}
            {view === "admin" && viewer.role === "admin" ? <AdminAuditPage /> : null}
            {view === "settings" ? (
              <SettingsPage viewer={viewer} onUpdated={setViewer} onLogout={logout} notice={settingsNotice} />
            ) : null}
          </div>
        </main>
      </div>
      <CommandPalette open={paletteOpen} commands={paletteCommands} onClose={() => setPaletteOpen(false)} />
    </>
  );
}
