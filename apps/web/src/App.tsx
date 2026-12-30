import { useEffect, useRef, useState } from "react";
import { Bot, MessageSquare, Settings, Users } from "lucide-react";
import type { ClientEvent } from "@mesh/contracts";
import { api, clearToken, getToken } from "./api";
import { AuthScreen } from "./components/AuthScreen";
import { ChatPage } from "./components/ChatPage";
import { FriendsPage } from "./components/FriendsPage";
import { AgentsPage } from "./components/AgentsPage";
import { SettingsPage } from "./components/SettingsPage";
import type { SelfProfile } from "./types";

type View = "chat" | "friends" | "agents" | "settings";

export function App() {
  const [viewer, setViewer] = useState<SelfProfile | null>(null);
  const [loading, setLoading] = useState(Boolean(getToken()));
  const [view, setView] = useState<View>("chat");
  const [incoming, setIncoming] = useState<ClientEvent | null>(null);
  const [requestedConversationId, setRequestedConversationId] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);
  const socketRef = useRef<WebSocket | null>(null);

  useEffect(() => {
    if (!getToken()) return;
    api<SelfProfile>("/me")
      .then(setViewer)
      .catch(() => clearToken())
      .finally(() => setLoading(false));
  }, []);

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

  if (loading) {
    return <main className="loading-screen">正在加载。</main>;
  }
  if (!viewer) {
    return <AuthScreen onAuth={setViewer} />;
  }

  const navItems: Array<{ id: View; label: string; icon: typeof MessageSquare }> = [
    { id: "chat", label: "会话", icon: MessageSquare },
    { id: "friends", label: "好友", icon: Users },
    { id: "agents", label: "Agent", icon: Bot },
    { id: "settings", label: "设置", icon: Settings },
  ];

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand compact">
          <span className="brand-mark">M</span>
          <div>
            <strong>MESH</strong>
            <small>{viewer.handle}</small>
          </div>
        </div>
        <nav>
          {navItems.map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                className={view === item.id ? "nav-item active" : "nav-item"}
                onClick={() => setView(item.id)}
              >
                <Icon size={18} /> {item.label}
              </button>
            );
          })}
        </nav>
        <footer className={connected ? "connection online" : "connection"}>
          <span className={connected ? "dot online" : "dot"} /> {connected ? "已连接" : "离线"}
        </footer>
      </aside>
      <main className="content">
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
        {view === "settings" ? <SettingsPage viewer={viewer} onUpdated={setViewer} onLogout={logout} /> : null}
      </main>
    </div>
  );
}
