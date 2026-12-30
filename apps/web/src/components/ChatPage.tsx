import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowUp, Bot, MessageSquare, RefreshCw, Send, User } from "lucide-react";
import { ApiError, api, get, post } from "../api";
import { StatusDot, stateText } from "./StatusDot";
import type { AgentSummary, ConversationSummary, MessageDTO, MessagesResponse, SelfProfile } from "../types";
import type { ClientEvent } from "@mesh/contracts";

type Props = {
  viewer: SelfProfile;
  incoming: ClientEvent | null;
  requestedConversationId: string | null;
  onConversationOpened: () => void;
};

function dedupeMessages(list: MessageDTO[]): MessageDTO[] {
  const map = new Map(list.map((message) => [message.id, message]));
  return [...map.values()].sort((a, b) => a.sequence - b.sequence);
}

export function ChatPage({ viewer, incoming, requestedConversationId, onConversationOpened }: Props) {
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [messages, setMessages] = useState<MessageDTO[]>([]);
  const [nextBefore, setNextBefore] = useState<number | null>(null);
  const [sharedAgents, setSharedAgents] = useState<AgentSummary[]>([]);
  const [targetAgentId, setTargetAgentId] = useState("");
  const [draft, setDraft] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);

  const loadConversations = useCallback(async () => {
    try {
      setConversations(await get<ConversationSummary[]>("/conversations"));
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "会话加载失败");
    }
  }, []);

  const openConversation = useCallback(async (conversationId: string) => {
    setSelectedId(conversationId);
    setLoading(true);
    setError(null);
    try {
      const [result, agents] = await Promise.all([
        get<MessagesResponse>(`/conversations/${conversationId}/messages?limit=50`),
        get<AgentSummary[]>(`/conversations/${conversationId}/agents`),
      ]);
      setMessages(result.messages);
      setNextBefore(result.nextBefore);
      setSharedAgents(agents);
      setTargetAgentId("");
      const lastSequence = result.messages.at(-1)?.sequence;
      if (lastSequence) {
        await post(`/conversations/${conversationId}/read-receipts`, { lastReadSequence: lastSequence });
        await loadConversations();
      }
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "消息加载失败");
    } finally {
      setLoading(false);
    }
  }, [loadConversations]);

  useEffect(() => {
    void loadConversations();
  }, [loadConversations]);

  useEffect(() => {
    if (requestedConversationId) {
      void openConversation(requestedConversationId);
      onConversationOpened();
    }
  }, [requestedConversationId, openConversation, onConversationOpened]);

  useEffect(() => {
    if (!incoming) return;
    if (incoming.kind === "conversation.message") {
      if (incoming.conversationId === selectedId) {
        setMessages((current) => dedupeMessages([...current, incoming.message]));
        bottomRef.current?.scrollIntoView({ behavior: "smooth" });
      }
      void loadConversations();
      return;
    }
    if (incoming.kind === "message.state" && incoming.conversationId === selectedId) {
      setMessages((current) => current.map((message) => (
        message.id === incoming.messageId ? { ...message, deliveryState: incoming.deliveryState } : message
      )));
      return;
    }
    if (incoming.kind === "friend.updated") void loadConversations();
    if (incoming.kind === "agent.updated" && selectedId) {
      void get<AgentSummary[]>(`/conversations/${selectedId}/agents`).then(setSharedAgents).catch(() => undefined);
    }
  }, [incoming, selectedId, loadConversations]);

  async function send(event: React.FormEvent) {
    event.preventDefault();
    if (!selectedId || !draft.trim()) return;
    const body = draft.trim();
    setDraft("");
    setError(null);
    try {
      const result = await post<{ message: MessageDTO; duplicate: boolean }>(
        `/conversations/${selectedId}/messages`,
        {
          type: "text",
          body,
          clientMessageId: crypto.randomUUID(),
          ...(targetAgentId ? { targetAgentId } : {}),
        },
      );
      setMessages((current) => dedupeMessages([...current, result.message]));
      bottomRef.current?.scrollIntoView({ behavior: "smooth" });
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "消息发送失败");
      setDraft(body);
    }
  }

  async function loadEarlier() {
    if (!selectedId || !nextBefore) return;
    try {
      const result = await get<MessagesResponse>(`/conversations/${selectedId}/messages?limit=50&before=${nextBefore}`);
      setMessages((current) => dedupeMessages([...result.messages, ...current]));
      setNextBefore(result.nextBefore);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "历史消息加载失败");
    }
  }

  const selected = conversations.find((conversation) => conversation.id === selectedId);
  const targetAgent = sharedAgents.find((agent) => agent.id === targetAgentId);

  return (
    <div className="chat-layout">
      <aside className="list-panel">
        <header className="panel-header">
          <h2>会话</h2>
          <button className="icon" type="button" onClick={() => void loadConversations()} aria-label="刷新会话" title="刷新会话">
            <RefreshCw size={16} />
          </button>
        </header>
        <div className="scroll-list">
          {conversations.length === 0 ? <p className="empty">还没有会话。先添加好友，再开始聊天。</p> : conversations.map((conversation) => (
            <button
              key={conversation.id}
              type="button"
              className={conversation.id === selectedId ? "list-item active" : "list-item"}
              onClick={() => void openConversation(conversation.id)}
            >
              <span className="avatar">{conversation.peer.nickname.slice(0, 1)}</span>
              <span className="list-main">
                <strong>{conversation.peer.nickname}</strong>
                <small>{conversation.lastMessagePreview ?? conversation.peer.handle}</small>
              </span>
              {conversation.unreadCount > 0 ? <span className="badge">{conversation.unreadCount}</span> : null}
            </button>
          ))}
        </div>
      </aside>

      <section className="chat-panel">
        {selected ? (
          <>
            <header className="chat-header">
              <span className="avatar large">{selected.peer.nickname.slice(0, 1)}</span>
              <div>
                <h2>{selected.peer.nickname}</h2>
                <small><StatusDot online={selected.peerPresence === "online"} /> {selected.peer.handle}</small>
              </div>
            </header>
            {loading ? <p className="empty">正在加载消息。</p> : (
              <div className="messages">
                {nextBefore ? (
                  <button className="ghost small center" type="button" onClick={() => void loadEarlier()}>
                    <ArrowUp size={14} /> 更早消息
                  </button>
                ) : null}
                {messages.length === 0 ? <p className="empty">还没有消息。</p> : messages.map((message) => {
                  const mine = message.senderUserId === viewer.id;
                  return (
                    <div key={message.id} className={mine ? "message-row mine" : "message-row"}>
                      <div className="message-bubble">
                        {!mine ? (
                          <div className="message-meta">
                            {message.type === "agent_reply" ? <Bot size={13} /> : <User size={13} />}
                            {message.type === "agent_reply" ? message.targetAgentName ?? "Agent" : selected.peer.nickname}
                          </div>
                        ) : null}
                        <p>{message.body}</p>
                        <small>
                          {new Date(message.createdAt).toLocaleTimeString()}
                          {mine ? ` · ${stateText(message.deliveryState)}` : ""}
                        </small>
                      </div>
                    </div>
                  );
                })}
                <div ref={bottomRef} />
              </div>
            )}
            <form className="composer" onSubmit={send}>
              <label className="compact">
                接收端
                <select value={targetAgentId} onChange={(event) => setTargetAgentId(event.target.value)}>
                  <option value="">好友本人</option>
                  {sharedAgents.map((agent) => (
                    <option key={agent.id} value={agent.id}>
                      {agent.displayName} · {agent.status === "online" ? "在线" : "离线排队"}
                    </option>
                  ))}
                </select>
              </label>
              {targetAgent ? (
                <small className="target-note"><MessageSquare size={13} /> 目标：{targetAgent.displayName}</small>
              ) : null}
              <textarea
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                placeholder={targetAgent ? `发送给 ${targetAgent.displayName}` : "发送给好友本人"}
                rows={2}
              />
              {error ? <p className="error-text">{error}</p> : null}
              <button className="primary" type="submit" disabled={!draft.trim()}>
                <Send size={16} /> 发送
              </button>
            </form>
          </>
        ) : (
          <div className="empty-state">
            <MessageSquare size={28} />
            <p>选择左侧会话，或从好友列表发起聊天。</p>
          </div>
        )}
      </section>
    </div>
  );
}
