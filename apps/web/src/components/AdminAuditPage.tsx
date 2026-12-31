import { useCallback, useEffect, useState } from "react";
import { Download, FileClock, RefreshCw, ShieldCheck } from "lucide-react";
import { ApiError, downloadBlob, get, post } from "../api";
import type { AuditEventDTO, AuditEventListDTO, ExportJobDTO, ExportJobListDTO } from "../types";

const ACTION_LABELS: Record<string, string> = {
  "admin.audit.query": "管理员查询全量审计",
  "admin.audit.export.request": "创建审计导出任务",
  "admin.retention.run": "执行数据保留清理",
  "audit.retention": "数据保留清理",
  "export.download": "下载导出结果",
  "user.data_export": "导出个人数据",
  "attachment.scan": "附件内容扫描",
  "notification.webhook.update": "更新通知 Webhook",
};

function actionLabel(action: string): string {
  return ACTION_LABELS[action] ?? action;
}

function statusLabel(job: ExportJobDTO): string {
  if (job.status === "queued") return "排队中";
  if (job.status === "processing") return "处理中";
  if (job.status === "completed") return "已完成";
  return `失败${job.errorCode ? `（${job.errorCode}）` : ""}`;
}

export function AdminAuditPage() {
  const [items, setItems] = useState<AuditEventDTO[]>([]);
  const [nextBefore, setNextBefore] = useState<string | null>(null);
  const [action, setAction] = useState("");
  const [decision, setDecision] = useState("");
  const [actorUserId, setActorUserId] = useState("");
  const [subjectUserId, setSubjectUserId] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [jobs, setJobs] = useState<ExportJobDTO[]>([]);
  const [exporting, setExporting] = useState(false);
  const [exportNotice, setExportNotice] = useState<string | null>(null);

  const buildParams = useCallback(() => {
    const params = new URLSearchParams();
    if (action.trim()) params.set("action", action.trim());
    if (decision) params.set("decision", decision);
    if (actorUserId.trim()) params.set("actorUserId", actorUserId.trim());
    if (subjectUserId.trim()) params.set("subjectUserId", subjectUserId.trim());
    if (from) params.set("from", new Date(from).toISOString());
    if (to) params.set("to", new Date(to).toISOString());
    return params;
  }, [action, decision, actorUserId, subjectUserId, from, to]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const params = buildParams();
      params.set("limit", "50");
      const result = await get<AuditEventListDTO>(`/admin/audit-events?${params.toString()}`);
      setItems(result.items);
      setNextBefore(result.nextBefore);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "加载全量审计失败");
    } finally {
      setLoading(false);
    }
  }, [buildParams]);

  const loadJobs = useCallback(async () => {
    try {
      const result = await get<ExportJobListDTO>("/exports?kind=audit");
      setJobs(result.items);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "加载导出任务失败");
    }
  }, []);

  useEffect(() => { void load(); void loadJobs(); }, [load, loadJobs]);

  async function loadMore() {
    if (!nextBefore) return;
    setLoading(true);
    setError(null);
    try {
      const params = buildParams();
      params.set("limit", "50");
      params.set("before", nextBefore);
      const result = await get<AuditEventListDTO>(`/admin/audit-events?${params.toString()}`);
      setItems((current) => [...current, ...result.items]);
      setNextBefore(result.nextBefore);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "加载全量审计失败");
    } finally {
      setLoading(false);
    }
  }

  async function createExportJob() {
    setExporting(true);
    setError(null);
    setExportNotice(null);
    try {
      const filters: Record<string, string> = {};
      const params = buildParams();
      for (const [key, value] of params.entries()) filters[key] = value;
      let job = await post<ExportJobDTO>("/exports", { kind: "audit", filters });
      for (let attempt = 0; attempt < 40 && (job.status === "queued" || job.status === "processing"); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 400));
        job = await get<ExportJobDTO>(`/exports/${job.id}`);
      }
      setExportNotice(
        job.status === "completed"
          ? `导出完成，共 ${job.rowCount ?? 0} 条记录，结果 24 小时内有效。`
          : `导出任务状态：${statusLabel(job)}`,
      );
      await loadJobs();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "创建审计导出任务失败");
    } finally {
      setExporting(false);
    }
  }

  async function downloadJob(job: ExportJobDTO) {
    try {
      await downloadBlob(`/exports/${job.id}/download`, job.fileName ?? `mesh-audit-export-${job.id}.csv`);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "下载导出结果失败");
    }
  }

  return (
    <div className="page">
      <header className="page-header">
        <h1><ShieldCheck size={22} /> 管理审计</h1>
        <p>
          管理员全量安全事件视图（不包含消息正文）。查看与导出操作本身都会写入审计日志；管理员权限由数据库角色实时判定。
        </p>
      </header>
      {error ? <p className="error-text">{error}</p> : null}
      <section className="panel">
        <div className="audit-filters">
          <label className="compact">
            操作类型
            <input value={action} onChange={(event) => setAction(event.target.value)} placeholder="例如 friend.request" aria-label="操作类型" />
          </label>
          <label className="compact">
            决策
            <select value={decision} onChange={(event) => setDecision(event.target.value)}>
              <option value="">全部</option>
              <option value="allow">允许 / 正常</option>
              <option value="deny">拒绝</option>
            </select>
          </label>
          <label className="compact">
            发起用户 ID
            <input value={actorUserId} onChange={(event) => setActorUserId(event.target.value)} placeholder="actor user id" aria-label="发起用户 ID" />
          </label>
          <label className="compact">
            影响用户 ID
            <input value={subjectUserId} onChange={(event) => setSubjectUserId(event.target.value)} placeholder="subject user id" aria-label="影响用户 ID" />
          </label>
          <label className="compact">
            起始时间
            <input type="datetime-local" value={from} onChange={(event) => setFrom(event.target.value)} aria-label="起始时间" />
          </label>
          <label className="compact">
            结束时间
            <input type="datetime-local" value={to} onChange={(event) => setTo(event.target.value)} aria-label="结束时间" />
          </label>
          <div className="actions">
            <button className="ghost small" type="button" onClick={() => void load()} disabled={loading}>
              <RefreshCw size={14} /> 刷新
            </button>
            <button className="ghost small" type="button" onClick={() => void createExportJob()} disabled={exporting}>
              <Download size={14} /> {exporting ? "正在导出…" : "创建审计导出任务"}
            </button>
          </div>
        </div>
        <p className="muted">当前筛选条件下最多导出 50000 条，后台生成 CSV 后可下载。</p>
        {exportNotice ? <p className="success-text">{exportNotice}</p> : null}
        {loading && items.length === 0 ? <p className="empty">正在加载全量审计。</p> : null}
        {!loading && items.length === 0 ? (
          <div className="empty-state">
            <FileClock size={26} />
            <p>没有符合条件的审计事件。</p>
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
                  {new Date(item.createdAt).toLocaleString()} · 管理员全量
                  {item.resourceType ? ` · ${item.resourceType}` : ""}
                  {item.resourceId ? ` #${item.resourceId}` : ""}
                  {item.detail ? ` · ${item.detail}` : ""}
                </small>
                {item.actorUserId || item.subjectUserId ? (
                  <small>
                    发起：{item.actorUserId ?? "-"} · 影响：{item.subjectUserId ?? "-"}
                  </small>
                ) : null}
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
      <section className="panel">
        <h2><FileClock size={16} /> 审计导出任务</h2>
        <p className="muted">后台导出任务仅本人可下载，结果保留 24 小时；成功下载也会写入安全日志。</p>
        <div className="actions">
          <button className="ghost small" type="button" onClick={() => void loadJobs()}>
            <RefreshCw size={14} /> 刷新任务
          </button>
        </div>
        {jobs.length === 0 ? <p className="empty">暂无审计导出任务。</p> : null}
        {jobs.map((job) => (
          <div key={job.id} className="result-row">
            <div>
              <strong>{statusLabel(job)}</strong>
              <small>
                创建于 {new Date(job.createdAt).toLocaleString()}
                {job.rowCount !== null ? ` · ${job.rowCount} 条记录` : ""}
                {job.expiresAt ? ` · 有效至 ${new Date(job.expiresAt).toLocaleString()}` : ""}
              </small>
            </div>
            {job.status === "completed" ? (
              <button className="ghost small" type="button" onClick={() => void downloadJob(job)}>
                <Download size={14} /> 下载 CSV
              </button>
            ) : null}
          </div>
        ))}
      </section>
    </div>
  );
}
