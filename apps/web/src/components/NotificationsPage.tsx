import { useCallback, useEffect, useState } from "react";
import { Bell, CheckCheck } from "lucide-react";
import type { ClientEvent } from "@mesh/contracts";
import { ApiError, get, post } from "../api";
import type { NotificationListDTO } from "../types";

type Props = {
  incoming: ClientEvent | null;
  onUnreadChange?: (count: number) => void;
};

export function NotificationsPage({ incoming, onUnreadChange }: Props) {
  const [data, setData] = useState<NotificationListDTO>({ items: [], unreadCount: 0 });
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const result = await get<NotificationListDTO>("/notifications?limit=60");
      setData(result);
      onUnreadChange?.(result.unreadCount);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "通知加载失败");
    }
  }, [onUnreadChange]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (
      incoming?.kind === "notifications.updated" ||
      incoming?.kind === "friend.request.received" ||
      incoming?.kind === "task.received" ||
      incoming?.kind === "task.updated"
    ) {
      void load();
    }
  }, [incoming, load]);

  async function markRead(id: string) {
    try {
      await post(`/notifications/${id}/read`);
      await load();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "操作失败");
    }
  }

  async function markAll() {
    try {
      await post("/notifications/read-all");
      await load();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "操作失败");
    }
  }

  return (
    <div className="page narrow">
      <header className="page-header">
        <h1>通知</h1>
        <p>{data.unreadCount} 条未读 · 好友申请、任务审批与执行结果、任务取消等站内通知</p>
      </header>
      {error ? <p className="error-text">{error}</p> : null}
      <section className="panel">
        <div className="panel-title-row">
          <h2><Bell size={16} /> 站内通知</h2>
          <button className="ghost small" type="button" onClick={() => void markAll()} disabled={data.unreadCount === 0}>
            <CheckCheck size={14} /> 全部标为已读
          </button>
        </div>
        {data.items.length === 0 ? (
          <p className="empty">暂无通知。收到好友申请、任务审批请求或任务状态变化时会出现在这里。</p>
        ) : data.items.map((item) => (
          <div key={item.id} className={item.readAt ? "notification-item" : "notification-item unread"}>
            <div>
              <strong>{item.title}</strong>
              {item.body ? <p>{item.body}</p> : null}
              <small>{new Date(item.createdAt).toLocaleString()}</small>
            </div>
            {!item.readAt ? (
              <button className="ghost small" type="button" onClick={() => void markRead(item.id)}>标为已读</button>
            ) : null}
          </div>
        ))}
      </section>
    </div>
  );
}
