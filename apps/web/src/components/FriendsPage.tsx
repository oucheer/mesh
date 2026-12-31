import { useCallback, useEffect, useState } from "react";
import { Check, Search, Send, Trash2, X } from "lucide-react";
import { ApiError, api, get, post } from "../api";
import { StatusDot } from "./StatusDot";
import type { FriendEntry, FriendRequestDTO, PublicProfile } from "../types";
import type { ClientEvent } from "@mesh/contracts";

type Props = {
  onOpenConversation: (conversationId: string) => void;
  incoming: ClientEvent | null;
};

export function FriendsPage({ onOpenConversation, incoming }: Props) {
  const [friends, setFriends] = useState<FriendEntry[]>([]);
  const [incomingRequests, setIncomingRequests] = useState<FriendRequestDTO[]>([]);
  const [outgoingRequests, setOutgoingRequests] = useState<FriendRequestDTO[]>([]);
  const [handle, setHandle] = useState("");
  const [lookupResult, setLookupResult] = useState<PublicProfile | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [friendList, incomingList, outgoingList] = await Promise.all([
        get<FriendEntry[]>("/friends"),
        get<FriendRequestDTO[]>("/friend-requests?direction=incoming"),
        get<FriendRequestDTO[]>("/friend-requests?direction=outgoing"),
      ]);
      setFriends(friendList);
      setIncomingRequests(incomingList);
      setOutgoingRequests(outgoingList);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "好友数据加载失败");
    }
  }, []);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (incoming?.kind === "friend.updated" || incoming?.kind === "friend.request.received") void load();
  }, [incoming, load]);

  async function lookup() {
    if (!handle.trim()) return;
    setLoading(true);
    setError(null);
    setLookupResult(null);
    try {
      setLookupResult(await get<PublicProfile>(`/users/lookup?handle=${encodeURIComponent(handle.trim())}`));
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "未找到用户");
    } finally {
      setLoading(false);
    }
  }

  async function sendRequest(userId?: string, targetHandle?: string) {
    setError(null);
    try {
      await post("/friend-requests", userId ? { userId } : { handle: targetHandle });
      await load();
      setLookupResult(null);
      setHandle("");
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "申请发送失败");
    }
  }

  async function decide(id: string, decision: "accept" | "reject") {
    setError(null);
    try {
      await post(`/friend-requests/${id}/decision`, { decision });
      await load();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "操作失败");
    }
  }

  async function withdraw(id: string) {
    try {
      await api(`/friend-requests/${id}`, { method: "DELETE" });
      await load();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "撤回失败");
    }
  }

  async function editRemark(userId: string, current: string | null | undefined) {
    const value = window.prompt("设置好友备注（留空清除）", current ?? "");
    if (value === null) return;
    setError(null);
    try {
      await api(`/friends/${userId}/remark`, { method: "PUT", body: JSON.stringify({ remark: value }) });
      await load();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "备注保存失败");
    }
  }

  async function removeFriend(userId: string) {
    if (!window.confirm("删除好友会同时撤销对方对你的 Agent 访问，确定继续？")) return;
    try {
      await api(`/friends/${userId}`, { method: "DELETE" });
      await load();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "删除好友失败");
    }
  }

  async function block(userId: string) {
    if (!window.confirm("拉黑将删除好友关系并阻止后续申请，确定继续？")) return;
    try {
      await post(`/blocks/${userId}`);
      await load();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "拉黑失败");
    }
  }

  return (
    <div className="page">
      <header className="page-header">
        <h1>好友</h1>
        <p>{friends.length} 位好友 · {incomingRequests.length} 个待处理申请</p>
      </header>
      {error ? <p className="error-text">{error}</p> : null}
      <section className="panel">
        <h2>添加好友</h2>
        <div className="inline-form">
          <input value={handle} onChange={(event) => setHandle(event.target.value)} placeholder="输入完整 MESH ID" />
          <button className="primary" type="button" onClick={() => void lookup()} disabled={loading || !handle.trim()}>
            <Search size={16} /> 搜索
          </button>
        </div>
        {lookupResult ? (
          <div className="result-row">
            <span className="avatar">{lookupResult.nickname.slice(0, 1)}</span>
            <div>
              <strong>{lookupResult.nickname}</strong>
              <small>{lookupResult.handle}</small>
            </div>
            <button className="primary" type="button" onClick={() => void sendRequest(undefined, lookupResult.handle)}>
              <Send size={16} /> 发送申请
            </button>
          </div>
        ) : null}
      </section>
      <section className="panel">
        <h2>待处理申请</h2>
        {incomingRequests.length === 0 ? <p className="empty">没有待处理申请。</p> : incomingRequests.map((request) => (
          <div key={request.id} className="result-row">
            <span className="avatar">{request.sender.nickname.slice(0, 1)}</span>
            <div>
              <strong>{request.sender.nickname}</strong>
              <small>{request.sender.handle}{request.note ? ` · ${request.note}` : ""}</small>
            </div>
            <div className="actions">
              <button className="primary" type="button" onClick={() => void decide(request.id, "accept")}><Check size={16} /> 接受</button>
              <button className="danger" type="button" onClick={() => void decide(request.id, "reject")}><X size={16} /> 拒绝</button>
            </div>
          </div>
        ))}
        {outgoingRequests.length === 0 ? null : outgoingRequests.map((request) => (
          <div key={request.id} className="result-row">
            <span className="avatar">{request.receiver.nickname.slice(0, 1)}</span>
            <div>
              <strong>{request.receiver.nickname}</strong>
              <small>等待对方处理</small>
            </div>
            <button className="ghost" type="button" onClick={() => void withdraw(request.id)}><X size={16} /> 撤回</button>
          </div>
        ))}
      </section>
      <section className="panel">
        <h2>好友列表</h2>
        {friends.length === 0 ? <p className="empty">还没有好友。使用上方 MESH ID 发送申请。</p> : friends.map((friend) => (
          <div key={friend.user.id} className="result-row">
            <span className="avatar">{friend.user.nickname.slice(0, 1)}</span>
            <div>
              <strong>{friend.remark ? `${friend.remark}（${friend.user.nickname}）` : friend.user.nickname} <StatusDot online={friend.presence === "online"} /></strong>
              <small>{friend.user.handle}{friend.user.bio ? ` · ${friend.user.bio}` : ""}</small>
            </div>
            <div className="actions">
              {friend.conversationId ? (
                <button className="primary" type="button" onClick={() => onOpenConversation(friend.conversationId!)}>聊天</button>
              ) : null}
              <button className="ghost" type="button" onClick={() => void editRemark(friend.user.id, friend.remark)}>备注</button>
              <button className="danger" type="button" onClick={() => void removeFriend(friend.user.id)}><Trash2 size={16} /> 删除</button>
              <button className="ghost" type="button" onClick={() => void block(friend.user.id)}>拉黑</button>
            </div>
          </div>
        ))}
      </section>
    </div>
  );
}
