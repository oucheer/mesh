import { useCallback, useEffect, useState } from "react";
import { Ban, Check, Download, FileText, ListTodo, RefreshCw, RotateCcw, X } from "lucide-react";
import type { ClientEvent } from "@mesh/contracts";
import { ApiError, downloadBlob, get, post } from "../api";
import {
  taskEventText,
  taskStatusText,
  taskToolText,
} from "./StatusDot";
import type { SelfProfile, TaskDetailResponse, TaskDTO } from "../types";

type Props = {
  viewer: SelfProfile;
  incoming: ClientEvent | null;
};

type Role = "pending" | "owner" | "requester" | "all";

const ACTIVE_STATUSES = ["awaiting_approval", "queued", "processing"];
const RETRYABLE_STATUSES = ["failed", "cancelled", "expired"];

function currentPendingStep(task: TaskDTO) {
  return task.approvals.find((step) => step.decision === null) ?? null;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function TasksPage({ viewer, incoming }: Props) {
  const [role, setRole] = useState<Role>("pending");
  const [tasks, setTasks] = useState<TaskDTO[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<TaskDetailResponse | null>(null);
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const loadList = useCallback(async () => {
    try {
      const list = await get<TaskDTO[]>(`/tasks?role=${role === "pending" ? "all" : role}`);
      const visible =
        role === "pending"
          ? list.filter(
              (task) => task.status === "awaiting_approval" && currentPendingStep(task)?.approverUserId === viewer.id,
            )
          : list;
      setTasks(visible);
      setSelectedId((current) => {
        if (current && visible.some((task) => task.id === current)) return current;
        return visible[0]?.id ?? null;
      });
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "任务列表加载失败");
    }
  }, [role, viewer.id]);

  const loadDetail = useCallback(async (taskId: string) => {
    setLoading(true);
    try {
      setDetail(await get<TaskDetailResponse>(`/tasks/${taskId}`));
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "任务详情加载失败");
      setDetail(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void loadList(); }, [loadList]);
  useEffect(() => {
    if (selectedId) void loadDetail(selectedId);
    else setDetail(null);
    setNote("");
  }, [selectedId, loadDetail]);

  useEffect(() => {
    if (incoming?.kind === "task.received" || incoming?.kind === "task.updated") {
      void loadList();
      if (selectedId) void loadDetail(selectedId);
    }
  }, [incoming, loadList, loadDetail, selectedId]);

  async function decide(decision: "approve" | "deny") {
    if (!selectedId) return;
    setError(null);
    try {
      await post(`/tasks/${selectedId}/approval`, { decision, note: note.trim() || undefined });
      setNote("");
      await loadList();
      await loadDetail(selectedId);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "审批失败");
    }
  }

  async function cancelTask() {
    if (!selectedId) return;
    if (!window.confirm("取消后 Gateway 将停止处理该任务，确定继续？")) return;
    setError(null);
    try {
      await post(`/tasks/${selectedId}/cancel`);
      await loadList();
      await loadDetail(selectedId);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "取消失败");
    }
  }

  async function retryTask() {
    if (!selectedId) return;
    if (!window.confirm("重试会创建一个新的任务 attempt（新的消息与审批），原任务保持不变。确定继续？")) return;
    setError(null);
    try {
      const result = await post<{ task: TaskDTO; duplicate: boolean }>(`/tasks/${selectedId}/retry`, {
        clientMessageId: crypto.randomUUID(),
      });
      const created = result.task;
      setSelectedId(created.id);
      if (role === "requester") {
        await loadList();
        await loadDetail(created.id);
      } else {
        setRole("requester");
      }
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "任务重试失败");
    }
  }

  const task = detail?.task;
  const isRequester = task?.requesterUserId === viewer.id;
  const isActive = task ? ACTIVE_STATUSES.includes(task.status) : false;
  const canRetry = Boolean(task && isRequester && RETRYABLE_STATUSES.includes(task.status));
  const approvals = task?.approvals ?? (task?.approval ? [task.approval] : []);
  const pendingStep = task ? approvals.find((step) => step.decision === null) ?? null : null;
  const canDecide = Boolean(
    task && task.status === "awaiting_approval" && pendingStep && pendingStep.approverUserId === viewer.id,
  );

  return (
    <div className="page">
      <header className="page-header">
        <h1>任务中心</h1>
        <p>任务请求必须经接收方人工审批后才会投递给 Agent 执行；普通聊天不会触发任务执行。</p>
      </header>
      {error ? <p className="error-text">{error}</p> : null}
      <div className="segmented task-roles">
        <button type="button" className={role === "pending" ? "active" : ""} onClick={() => setRole("pending")}>待我审批</button>
        <button type="button" className={role === "owner" ? "active" : ""} onClick={() => setRole("owner")}>我的 Agent</button>
        <button type="button" className={role === "requester" ? "active" : ""} onClick={() => setRole("requester")}>我发起的</button>
        <button type="button" className={role === "all" ? "active" : ""} onClick={() => setRole("all")}>全部</button>
      </div>
      <div className="task-layout">
        <section className="panel task-list">
          <h2><ListTodo size={16} /> 任务列表 <button className="icon" type="button" onClick={() => void loadList()} aria-label="刷新任务"><RefreshCw size={14} /></button></h2>
          {tasks.length === 0 ? (
            <p className="empty">暂无任务。任务请求与普通聊天的区别：任务请求会明确声明目标、工具范围和超时，并等待审批。</p>
          ) : tasks.map((item) => (
            <button
              key={item.id}
              type="button"
              className={item.id === selectedId ? "result-row active" : "result-row"}
              onClick={() => setSelectedId(item.id)}
            >
              <div>
                <strong>{item.goal.slice(0, 40)}</strong>
                <small>
                  {item.peer ? `${item.peer.nickname} · ` : ""}{item.agentName} · {new Date(item.createdAt).toLocaleString()}
                </small>
              </div>
              <span className={`status-pill status-${item.status}`}>{taskStatusText(item.status)}</span>
            </button>
          ))}
        </section>
        <section className="panel task-detail">
          {task ? (
            <>
              <div className="task-heading">
                <div>
                  <h2>{task.goal}</h2>
                  <small>
                    发起人：{task.requesterUserId === viewer.id ? "我" : task.peer?.nickname ?? task.requesterUserId}
                    {" · "}目标 Agent：{task.agentName}
                    {" · "}第 {task.attemptNumber} 次尝试{task.retryOfTaskId ? "（由重试创建）" : ""}
                    {" · "}创建于 {new Date(task.createdAt).toLocaleString()}
                  </small>
                </div>
                <span className={`status-pill status-${task.status}`}>{taskStatusText(task.status)}</span>
              </div>
              {loading ? <p className="empty">正在加载任务详情。</p> : null}
              <dl className="task-meta">
                <dt>任务编号</dt><dd>{task.id}</dd>
                <dt>有效期至</dt><dd>{new Date(task.expiresAt).toLocaleString()}</dd>
                <dt>工具范围</dt>
                <dd>{task.scope.tools.length === 0 ? "无（仅文本推理）" : task.scope.tools.map(taskToolText).join("、")}</dd>
                <dt>允许路径</dt>
                <dd>{task.scope.allowedPaths.length === 0 ? "未授权任何路径" : task.scope.allowedPaths.join("、")}</dd>
                <dt>超时</dt><dd>{task.scope.timeoutSeconds} 秒</dd>
                <dt>审批</dt>
                <dd>
                  {task.status === "awaiting_approval" && pendingStep
                    ? `等待${pendingStep.approverRole === "requester" ? "发起人确认" : "Agent 所有者批准"}（第 ${pendingStep.step}/${approvals.length} 步）`
                    : approvals.length > 0 && approvals.every((step) => step.decision === "approved")
                      ? "全部审批已完成"
                      : approvals.some((step) => step.decision === "denied")
                        ? "已拒绝"
                        : "未审批"}
                </dd>
              </dl>
              {approvals.length > 0 ? (
                <div className="approval-steps">
                  <h3>审批步骤</h3>
                  {approvals.map((step) => {
                    const stepState =
                      step.decision === "approved"
                        ? "已批准"
                        : step.decision === "denied"
                          ? "已拒绝"
                          : task.status === "awaiting_approval"
                            ? "待审批"
                            : "未进行";
                    return (
                      <div key={step.id} className="result-row">
                        <div>
                          <strong>
                            第 {step.step} 步 · {step.approverRole === "requester" ? "发起人确认" : "Agent 所有者批准"}
                          </strong>
                          <small>
                            {step.approverUserId === viewer.id
                              ? "由我审批"
                              : step.approverRole === "requester"
                                ? "由发起人审批"
                                : `由 ${task.peer?.nickname ?? "Agent 所有者"} 审批`}
                            {" · "}
                            {stepState}
                            {step.decisionNote ? `（备注：${step.decisionNote}）` : ""}
                            {" · "}截止 {new Date(step.expiresAt).toLocaleString()}
                          </small>
                        </div>
                        <span
                          className={
                            step.decision === "approved"
                              ? "status-pill status-completed"
                              : step.decision === "denied"
                                ? "status-pill status-rejected"
                                : "status-pill"
                          }
                        >
                          {stepState}
                        </span>
                      </div>
                    );
                  })}
                </div>
              ) : null}
              {canDecide && pendingStep ? (
                <div className="approval-box">
                  <label>
                    {pendingStep.approverRole === "requester" ? "确认备注（可选）" : "审批备注（可选）"}
                    <textarea
                      value={note}
                      onChange={(event) => setNote(event.target.value)}
                      rows={2}
                      maxLength={500}
                      placeholder={pendingStep.approverRole === "requester" ? "说明确认的目标与范围" : "说明批准或拒绝的原因"}
                    />
                  </label>
                  <p className="warning-text">
                    {pendingStep.approverRole === "requester"
                      ? "该任务命中 Agent 的高风险审批策略，需你先确认目标与工具范围；确认后仍需 Agent 所有者批准，所有者批准前不会执行。"
                      : "批准后 Gateway 将按上述工具与路径范围执行；壳命令不会在 MESH 云端执行。"}
                  </p>
                  <div className="actions">
                    <button className="primary" type="button" onClick={() => void decide("approve")}>
                      <Check size={16} /> {pendingStep.approverRole === "requester" ? "确认并提交所有者审批" : "批准执行"}
                    </button>
                    <button className="danger" type="button" onClick={() => void decide("deny")}>
                      <X size={16} /> {pendingStep.approverRole === "requester" ? "拒绝并撤回请求" : "拒绝"}
                    </button>
                  </div>
                </div>
              ) : null}
              {task.status === "awaiting_approval" && !canDecide && pendingStep ? (
                <p className="muted">
                  当前等待{pendingStep.approverRole === "requester" ? "发起人确认" : "Agent 所有者批准"}（第 {pendingStep.step} 步）。
                </p>
              ) : null}
              {isActive ? (
                <div className="actions">
                  <button className="danger" type="button" onClick={() => void cancelTask()}><Ban size={16} /> 取消任务</button>
                </div>
              ) : null}
              {canRetry ? (
                <div className="actions">
                  <button className="ghost" type="button" onClick={() => void retryTask()}><RotateCcw size={16} /> 重试任务（新 attempt）</button>
                </div>
              ) : null}
              {task.resultBody ? (
                <div className="task-result">
                  <h3>执行结果</h3>
                  <pre>{task.resultBody}</pre>
                </div>
              ) : null}
              {task.artifacts.length > 0 ? (
                <div className="task-result">
                  <h3>结果产物（{task.artifacts.length}）</h3>
                  <div className="attachment-list">
                    {task.artifacts.map((artifact) => (
                      <div key={artifact.id} className="attachment-card">
                        <span className="avatar"><FileText size={16} /></span>
                        <div className="attachment-meta">
                          <strong>{artifact.fileName}</strong>
                          <small>{artifact.mimeType} · {formatBytes(artifact.sizeBytes)}</small>
                        </div>
                        <button
                          className="ghost small"
                          type="button"
                          onClick={() => {
                            void downloadBlob(
                              `/tasks/${task.id}/artifacts/${artifact.id}`,
                              artifact.fileName,
                            ).catch((caught) => {
                              setError(caught instanceof ApiError ? caught.message : "产物下载失败");
                            });
                          }}
                        >
                          <Download size={14} /> 下载
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
              {task.errorCode ? <p className="error-text">失败原因：{task.errorCode}</p> : null}
              <div className="timeline">
                <h3>事件记录</h3>
                {detail?.events.map((event) => (
                  <div key={event.id} className="timeline-item">
                    <span className="dot online" />
                    <div>
                      <strong>{taskEventText(event.type)}</strong>
                      <small>
                        {new Date(event.createdAt).toLocaleString()}
                        {event.actorUserId ? ` · ${event.actorUserId === viewer.id ? "我" : "相关用户"}` : ""}
                        {event.detail ? ` · ${event.detail}` : ""}
                      </small>
                    </div>
                  </div>
                ))}
              </div>
            </>
          ) : (
            <div className="empty-state">
              <ListTodo size={28} />
              <p>选择左侧任务查看审批与执行详情。</p>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
