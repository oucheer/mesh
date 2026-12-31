import { useCallback, useEffect, useState } from "react";
import { Download, RefreshCw, ScrollText } from "lucide-react";
import { ApiError, apiBlob, get } from "../api";
import type { AuditEventDTO, AuditEventListDTO } from "../types";

const ACTION_LABELS: Record<string, string> = {
  "account.delete": "账号注销",
  "attachment.upload": "上传附件",
  "attachment.scan": "附件内容扫描",
  "auth.register": "注册账号",
  "auth.login": "登录",
  "auth.logout": "退出登录",
  "user.register": "注册账号",
  "user.login": "登录",
  "user.logout": "退出登录",
  "user.data_export": "导出个人数据",
  "oauth.bind": "绑定第三方登录身份",
  "oauth.unlink": "解绑第三方登录身份",
  "device.pairing.create": "创建设备配对码",
  "device.pairing.complete": "完成设备配对",
  "device.revoke": "撤销设备",
  "friend.block": "拉黑用户",
  "friend.unblock": "解除拉黑",
  "friend.remark.update": "更新好友备注",
  "friend.delete": "删除好友",
  "friend.request": "发送好友申请",
  "friend.accept": "接受好友申请",
  "friend.request.reject": "拒绝好友申请",
  "user.block": "拉黑用户",
  "user.unblock": "解除拉黑",
  "message.recall": "撤回消息",
  "message.send": "发送消息",
  "notification.preferences.update": "更新通知偏好",
  "notification.webhook.update": "更新通知 Webhook",
  "export.download": "下载导出结果",
  "task.artifact": "上传任务产物",
  "task.approve": "批准任务",
  "task.approval_step": "审批步骤决策",
  "task.cancel": "取消任务",
  "task.fail": "任务失败",
  "task.reject": "拒绝任务",
  "task.request": "发起任务请求",
  "task.retry": "重试任务",
  "task.start": "Agent 开始执行",
  "task.expire": "任务过期",
  "task.complete": "任务完成",
  "task.update": "任务状态更新",
};

function actionLabel(action: string): string {
  return ACTION_LABELS[action] ?? action;
}

export function AuditPage() {
  const [items, setItems] = useState<AuditEventDTO[]>([]);
  const [nextBefore, setNextBefore] = useState<string | null>(null);
  const [action, setAction] = useState("");
  const [decision, setDecision] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const buildQuery = useCallback(
    (extra: Record<string, string> = {}) => {
      const params = new URLSearchParams();
      if (action.trim()) params.set("action", action.trim());
      if (decision) params.set("decision", decision);
      for (const [key, value] of Object.entries(extra)) params.set(key, value);
      const query = params.toString();
      return query ? `?${query}` : "";
    },
    [action, decision],
  );

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await get<AuditEventListDTO>(`/audit-events${buildQuery({ limit: "30" })}`);
      setItems(result.items);
      setNextBefore(result.nextBefore);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "安全日志加载失败");
    } finally {
      setLoading(false);
    }
  }, [buildQuery]);

  useEffect(() => { void load(); }, [load]);

  async function loadMore() {
    if (!nextBefore) return;
    setLoading(true);
    setError(null);
    try {
      const result = await get<AuditEventListDTO>(
        `/audit-events${buildQuery({ limit: "30", before: nextBefore })}`,
      );
      setItems((current) => [...current, ...result.items]);
      setNextBefore(result.nextBefore);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "安全日志加载失败");
    } finally {
      setLoading(false);
    }
  }

  async function exportCsv() {
    setError(null);
    try {
      const response = await apiBlob(`/audit-events/export${buildQuery({ format: "csv" })}`);
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = "mesh-audit-events.csv";
      anchor.click();
      URL.revokeObjectURL(url);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "导出失败");
    }
  }

  return (
    <div className="page">
      <header className="page-header">
        <h1>安全日志</h1>
        <p>展示与当前账号相关的安全事件：本人发起、被拒绝的操作，以及影响本人的授权、审批、撤销与账号变更。仅本人可见，最多导出最近 1000 条。</p>
      </header>
      {error ? <p className="error-text">{error}</p> : null}
      <section className="panel">
        <div className="audit-filters">
          <label className="compact">
            操作类型
            <input
              value={action}
              onChange={(event) => setAction(event.target.value)}
              placeholder="例如 task.approve"
              aria-label="按操作类型筛选"
            />
          </label>
          <label className="compact">
            决策
            <select value={decision} onChange={(event) => setDecision(event.target.value)}>
              <option value="">全部</option>
              <option value="allow">允许 / 正常</option>
              <option value="deny">拒绝</option>
            </select>
          </label>
          <div className="actions">
            <button className="ghost small" type="button" onClick={() => void load()} disabled={loading}>
              <RefreshCw size={14} /> 刷新
            </button>
            <button className="ghost small" type="button" onClick={() => void exportCsv()}>
              <Download size={14} /> 导出 CSV
            </button>
          </div>
        </div>
        {loading && items.length === 0 ? <p className="empty">正在加载安全日志。</p> : null}
        {!loading && items.length === 0 ? (
          <div className="empty-state">
            <ScrollText size={26} />
            <p>没有符合条件的安全日志。</p>
          </div>
        ) : null}
        <div className="audit-list">
          {items.map((item) => (
            <div key={item.id} className="result-row audit-row">
              <div>
                <strong>
                  {actionLabel(item.action)}
                  {item.decision === "deny" ? <span className="status-pill status-failed">已拒绝</span> : null}
                </strong>
                <small>
                  {new Date(item.createdAt).toLocaleString()} · {item.role === "actor" ? "本人操作" : "影响本人"}
                  {item.resourceType ? ` · ${item.resourceType}` : ""}
                  {item.resourceId ? ` #${item.resourceId}` : ""}
                  {item.detail ? ` · ${item.detail}` : ""}
                </small>
              </div>
              <small className="muted">{item.action}</small>
            </div>
          ))}
        </div>
        {nextBefore ? (
          <button className="ghost small center" type="button" onClick={() => void loadMore()} disabled={loading}>
            {loading ? "正在加载…" : "加载更多"}
          </button>
        ) : null}
      </section>
    </div>
  );
}
