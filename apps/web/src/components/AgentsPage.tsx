import { useCallback, useEffect, useRef, useState } from "react";
import { Bot, Check, Laptop, Plus, RefreshCw, Trash2, X } from "lucide-react";
import { ApiError, api, get, post } from "../api";
import type {
  AgentPermissionSummary,
  AgentSummary,
  DeviceRequestDTO,
  DeviceSummary,
  DiscoveredAgentDTO,
  DiscoveredAgentsResponse,
  DiscoveredDeviceDTO,
  FriendEntry,
} from "../types";
import type { ClientEvent } from "@mesh/contracts";

type Props = { incoming: ClientEvent | null };

function formatClock(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function errorText(caught: unknown, fallback: string): string {
  return caught instanceof ApiError ? caught.message : fallback;
}

function clearBindDeviceParam(): void {
  const url = new URL(window.location.href);
  if (url.searchParams.has("bindDevice")) {
    url.searchParams.delete("bindDevice");
    window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
  }
}

export function AgentsPage({ incoming }: Props) {
  const [agents, setAgents] = useState<AgentSummary[]>([]);
  const [devices, setDevices] = useState<DeviceSummary[]>([]);
  const [discoveredDevices, setDiscoveredDevices] = useState<DiscoveredDeviceDTO[]>([]);
  const [requests, setRequests] = useState<DeviceRequestDTO[]>([]);
  const [friends, setFriends] = useState<FriendEntry[]>([]);
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [selectedOption, setSelectedOption] = useState<{ deviceId: string; key: string } | null>(null);
  const [permissions, setPermissions] = useState<AgentPermissionSummary[]>([]);
  const [shareUserId, setShareUserId] = useState("");
  const [shareText, setShareText] = useState(true);
  const [shareTask, setShareTask] = useState(false);
  const [policyMode, setPolicyMode] = useState<"owner_only" | "two_person">("owner_only");
  const [policyTools, setPolicyTools] = useState<string[]>([]);
  const [policySaving, setPolicySaving] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const requestPanelRef = useRef<HTMLElement | null>(null);
  const scrolledForRequestRef = useRef(false);
  const [targetRequestId] = useState(() => new URLSearchParams(window.location.search).get("bindDevice"));

  const load = useCallback(async () => {
    try {
      const [agentList, deviceList, friendList, discovered, pending] = await Promise.all([
        get<AgentSummary[]>("/agents"),
        get<DeviceSummary[]>("/devices"),
        get<FriendEntry[]>("/friends"),
        get<DiscoveredAgentsResponse>("/devices/discovered"),
        get<{ requests: DeviceRequestDTO[] }>("/devices/requests"),
      ]);
      setAgents(agentList);
      setDevices(deviceList);
      setFriends(friendList);
      setDiscoveredDevices(discovered.devices);
      setRequests(pending.requests);
      setSelectedAgentId((current) => current ?? agentList[0]?.id ?? null);
    } catch (caught) {
      setError(errorText(caught, "Agent 数据加载失败"));
    }
  }, []);

  const loadPermissions = useCallback(async (agentId: string) => {
    try {
      setPermissions(await get<AgentPermissionSummary[]>(`/agents/${agentId}/permissions`));
    } catch (caught) {
      setError(errorText(caught, "授权数据加载失败"));
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), 5000);
    return () => window.clearInterval(timer);
  }, [load]);

  useEffect(() => {
    if (incoming?.kind === "agent.updated" || incoming?.kind === "device.updated") void load();
  }, [incoming, load]);

  useEffect(() => {
    if (selectedAgentId) void loadPermissions(selectedAgentId);
    else setPermissions([]);
  }, [selectedAgentId, loadPermissions]);

  useEffect(() => {
    const agent = agents.find((item) => item.id === selectedAgentId);
    if (agent) {
      setPolicyMode(agent.approvalPolicy.mode);
      setPolicyTools(agent.approvalPolicy.tools);
    }
  }, [selectedAgentId, agents]);

  useEffect(() => {
    if (scrolledForRequestRef.current || !targetRequestId) return;
    if (!requests.some((request) => request.id === targetRequestId)) return;
    scrolledForRequestRef.current = true;
    requestPanelRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [requests, targetRequestId]);

  async function approveRequest(requestId: string) {
    setError(null);
    setNotice(null);
    setBusy(`approve:${requestId}`);
    try {
      const result = await post<{ deviceId: string; name: string }>(`/devices/requests/${requestId}/approve`);
      clearBindDeviceParam();
      setNotice(`已允许「${result.name}」接入，正在识别本机 Agent…`);
      await load();
    } catch (caught) {
      setError(errorText(caught, "允许设备接入失败"));
    } finally {
      setBusy(null);
    }
  }

  async function denyRequest(requestId: string) {
    setError(null);
    setNotice(null);
    setBusy(`deny:${requestId}`);
    try {
      await post(`/devices/requests/${requestId}/deny`);
      clearBindDeviceParam();
      setNotice("已拒绝该设备接入请求。");
      await load();
    } catch (caught) {
      setError(errorText(caught, "拒绝设备接入失败"));
    } finally {
      setBusy(null);
    }
  }

  async function rescanDevice(deviceId: string) {
    setError(null);
    setNotice(null);
    setBusy(`rescan:${deviceId}`);
    try {
      await post(`/devices/${deviceId}/rescan`);
      setNotice("正在重新识别本机 Agent…");
      window.setTimeout(() => void load(), 1500);
    } catch (caught) {
      setError(errorText(caught, "重新识别失败"));
    } finally {
      setBusy(null);
    }
  }

  async function bindDiscoveredAgent(device: DiscoveredDeviceDTO, agent: DiscoveredAgentDTO) {
    setError(null);
    setNotice(null);
    setBusy(`bind:${device.id}:${agent.key}`);
    try {
      const created = await post<AgentSummary>(
        `/devices/${device.id}/discovered/${encodeURIComponent(agent.key)}/bind`,
        {},
      );
      setSelectedAgentId(created.id);
      setSelectedOption(null);
      setNotice(`已绑定「${created.displayName}」。`);
      await load();
    } catch (caught) {
      setError(errorText(caught, "绑定 Agent 失败"));
    } finally {
      setBusy(null);
    }
  }

  async function unbindAgent(agent: AgentSummary) {
    if (!window.confirm(`解绑「${agent.displayName}」将撤销它的分享并取消进行中的任务，确定继续？`)) return;
    setError(null);
    setNotice(null);
    setBusy(`delete:${agent.id}`);
    try {
      await api(`/agents/${agent.id}`, { method: "DELETE" });
      setSelectedAgentId(null);
      setNotice(`已解绑「${agent.displayName}」。`);
      await load();
    } catch (caught) {
      setError(errorText(caught, "解绑失败"));
    } finally {
      setBusy(null);
    }
  }

  async function toggleDefault(agent: AgentSummary) {
    setError(null);
    setNotice(null);
    try {
      await api(`/agents/${agent.id}`, { method: "PATCH", body: JSON.stringify({ isDefaultReceiver: !agent.isDefaultReceiver }) });
      await load();
    } catch (caught) {
      setError(errorText(caught, "更新失败"));
    }
  }

  async function revokeDevice(deviceId: string) {
    if (!window.confirm("撤销设备会使连接凭证立即失效并断开本机 Gateway，确定继续？")) return;
    setError(null);
    setNotice(null);
    setBusy(`revoke:${deviceId}`);
    try {
      await api(`/devices/${deviceId}`, { method: "DELETE" });
      setNotice("设备已撤销。");
      await load();
    } catch (caught) {
      setError(errorText(caught, "撤销失败"));
    } finally {
      setBusy(null);
    }
  }

  async function shareAgent(agentId: string) {
    if (!shareUserId) return;
    const allowedTypes = [
      ...(shareText ? ["text"] : []),
      ...(shareTask ? ["task_request"] : []),
    ];
    if (allowedTypes.length === 0) {
      setError("请至少选择一种分享能力");
      return;
    }
    try {
      await post(`/agents/${agentId}/permissions`, { userId: shareUserId, allowedTypes });
      setShareUserId("");
      await loadPermissions(agentId);
    } catch (caught) {
      setError(errorText(caught, "分享失败"));
    }
  }

  async function revokePermission(agentId: string, permissionId: string) {
    try {
      await api(`/agents/${agentId}/permissions/${permissionId}`, { method: "DELETE" });
      await loadPermissions(agentId);
    } catch (caught) {
      setError(errorText(caught, "撤销失败"));
    }
  }

  async function savePolicy() {
    if (!selectedAgent) return;
    setPolicySaving(true);
    setError(null);
    try {
      await api(`/agents/${selectedAgent.id}`, {
        method: "PATCH",
        body: JSON.stringify({ approvalPolicy: { mode: policyMode, tools: policyTools } }),
      });
      setNotice("审批策略已保存。");
      await load();
    } catch (caught) {
      setError(errorText(caught, "审批策略保存失败"));
    } finally {
      setPolicySaving(false);
    }
  }

  function togglePolicyTool(tool: string) {
    setPolicyTools((current) =>
      current.includes(tool) ? current.filter((item) => item !== tool) : [...current, tool],
    );
  }

  const selectedAgent = agents.find((agent) => agent.id === selectedAgentId);
  const deviceName = (deviceId: string | null) =>
    deviceId ? devices.find((item) => item.id === deviceId)?.name ?? "设备" : null;

  return (
    <div className="page">
      <header className="page-header">
        <h1>Agent 与设备</h1>
        <p>{agents.length} 个 Agent · 启动本机 Gateway 即可自动识别本机 Agent</p>
      </header>
      {error ? <p className="error-text">{error}</p> : null}
      {notice ? <p className="success-text">{notice}</p> : null}

      {requests.length > 0 ? (
        <section ref={requestPanelRef} className="panel device-request-panel">
          <h2><Laptop size={18} /> 待接入的本地设备</h2>
          <p className="muted">
            本机 Gateway 启动后会自动出现在这里。点击“允许绑定”即可完成接入，无需手动输入配对码。
          </p>
          {requests.map((request) => {
            const isTarget = request.id === targetRequestId;
            return (
              <div key={request.id} className={isTarget ? "result-row request-row highlight" : "result-row request-row"}>
                <span className="avatar"><Laptop size={16} /></span>
                <div>
                  <strong>
                    {request.deviceName}
                    {isTarget ? <span className="status-pill status-completed">来自本机链接</span> : null}
                  </strong>
                  <small>
                    {request.platform} · 发起于 {formatClock(request.requestedAt)} · 有效期至 {formatClock(request.expiresAt)}
                  </small>
                </div>
                <div className="actions">
                  <button
                    className="primary"
                    type="button"
                    onClick={() => void approveRequest(request.id)}
                    disabled={busy !== null}
                  >
                    <Check size={15} /> 允许绑定
                  </button>
                  <button
                    className="ghost"
                    type="button"
                    onClick={() => void denyRequest(request.id)}
                    disabled={busy !== null}
                  >
                    拒绝
                  </button>
                </div>
              </div>
            );
          })}
        </section>
      ) : null}

      <section className="panel">
        <h2><Bot size={18} /> 绑定本地 Agent</h2>
        {discoveredDevices.length === 0 ? (
          <div className="empty-state">
            <Laptop size={28} />
            <strong>尚未接入本机 Gateway</strong>
            <p>在仓库根目录运行 <code>pnpm dev:gateway</code>，并在上方允许设备接入。</p>
          </div>
        ) : discoveredDevices.map((device) => {
          const selectedKey = selectedOption?.deviceId === device.id ? selectedOption.key : null;
          const pickedAgent = device.agents.find((agent) => agent.key === selectedKey) ?? null;
          return (
            <div key={device.id} className="agent-picker">
              <div className="agent-picker-head">
                <div className="agent-picker-title">
                  <span className="device-glyph"><Laptop size={18} /></span>
                  <div>
                    <strong>{device.name}</strong>
                    <small>{device.connected ? "在线" : "离线"}</small>
                  </div>
                </div>
                <div className="actions">
                  {device.connected ? (
                    <button
                      className="ghost small"
                      type="button"
                      onClick={() => void rescanDevice(device.id)}
                      disabled={busy !== null}
                    >
                      <RefreshCw size={14} /> {busy === `rescan:${device.id}` ? "识别中…" : "重新识别"}
                    </button>
                  ) : null}
                  <button
                    className="danger small"
                    type="button"
                    onClick={() => void revokeDevice(device.id)}
                    disabled={busy !== null}
                  >
                    <X size={14} /> 撤销设备
                  </button>
                </div>
              </div>
              {device.agents.length === 0 ? (
                <p className="empty">未识别到已安装的 Agent 应用。</p>
              ) : (
                <>
                  <div className="agent-option-list" role="radiogroup" aria-label={`${device.name} 上识别到的 Agent`}>
                    {device.agents.map((agent) => {
                      const bound = Boolean(agent.boundAgentId);
                      const selected = selectedKey === agent.key;
                      return (
                        <label
                          key={agent.id}
                          className={["agent-option", selected ? "selected" : "", bound ? "bound" : ""].filter(Boolean).join(" ")}
                        >
                          <input
                            type="radio"
                            name={`agent-option-${device.id}`}
                            checked={selected}
                            disabled={bound || busy !== null}
                            onChange={() => setSelectedOption({ deviceId: device.id, key: agent.key })}
                          />
                          <span className="agent-option-name">{agent.label}</span>
                          {bound ? <span className="agent-option-tag">已绑定</span> : null}
                        </label>
                      );
                    })}
                  </div>
                  <div className="agent-picker-actions">
                    <button
                      className="primary"
                      type="button"
                      onClick={() => pickedAgent && void bindDiscoveredAgent(device, pickedAgent)}
                      disabled={!pickedAgent || Boolean(pickedAgent.boundAgentId) || busy !== null}
                    >
                      <Plus size={15} />{" "}
                      {pickedAgent && busy === `bind:${device.id}:${pickedAgent.key}` ? "绑定中…" : "绑定所选 Agent"}
                    </button>
                  </div>
                </>
              )}
            </div>
          );
        })}
      </section>

      <section className="panel">
        <h2>我的 Agent</h2>
        {agents.length === 0 ? (
          <p className="empty">还没有绑定任何 Agent。在上方选择识别到的 Agent 完成绑定。</p>
        ) : agents.map((agent) => (
          <div key={agent.id} className={agent.id === selectedAgentId ? "result-row active" : "result-row"}>
            <span className="avatar"><Bot size={16} /></span>
            <div>
              <strong>{agent.displayName}</strong>
              <small>
                {agent.status === "online" ? "在线" : "离线"}
                {" · "}
                {deviceName(agent.deviceId) ? `设备 ${deviceName(agent.deviceId)}` : "未绑定设备"}
                {agent.isDefaultReceiver ? " · 默认接收" : ""}
              </small>
            </div>
            <div className="actions">
              <button className="ghost" type="button" onClick={() => setSelectedAgentId(agent.id)}>管理</button>
              <button className="ghost" type="button" onClick={() => void toggleDefault(agent)}>
                {agent.isDefaultReceiver ? "取消默认" : "设为默认"}
              </button>
              <button
                className="danger"
                type="button"
                onClick={() => void unbindAgent(agent)}
                disabled={busy !== null}
              >
                <Trash2 size={16} /> {agent.deviceId ? "解绑" : "删除"}
              </button>
            </div>
          </div>
        ))}
      </section>

      {selectedAgent ? (
        <section className="panel">
          <h2>任务审批策略 · {selectedAgent.displayName}</h2>
          <p className="muted">
            决定好友向该 Agent 发起任务请求时需要几级人工审批。无论策略如何，未通过全部审批的任务都不会投递给 Gateway。
          </p>
          <div className="stack-form">
            <label>
              审批模式
              <select
                value={policyMode}
                onChange={(event) => setPolicyMode(event.target.value as "owner_only" | "two_person")}
              >
                <option value="owner_only">仅所有者审批（默认）</option>
                <option value="two_person">高风险任务双人确认（发起人先确认 → 所有者批准）</option>
              </select>
            </label>
            {policyMode === "two_person" ? (
              <div>
                <p className="muted">
                  触发条件：不勾选任何工具时全部任务都需双人确认；勾选后仅当任务使用所选工具时升级为双人确认。
                </p>
                <div className="checkbox-row">
                  <label className="check-label">
                    <input
                      type="checkbox"
                      checked={policyTools.includes("read_files")}
                      onChange={() => togglePolicyTool("read_files")}
                    />
                    读取指定路径文件（read_files）
                  </label>
                  <label className="check-label">
                    <input
                      type="checkbox"
                      checked={policyTools.includes("shell")}
                      onChange={() => togglePolicyTool("shell")}
                    />
                    执行命令（shell）
                  </label>
                </div>
              </div>
            ) : null}
            <div className="actions">
              <button className="primary" type="button" onClick={() => void savePolicy()} disabled={policySaving}>
                {policySaving ? "保存中…" : "保存审批策略"}
              </button>
            </div>
          </div>
        </section>
      ) : null}

      {selectedAgent ? (
        <section className="panel">
          <h2>分享 {selectedAgent.displayName}</h2>
          <div className="checkbox-row">
            <label className="check-label">
              <input type="checkbox" checked={shareText} onChange={(event) => setShareText(event.target.checked)} />
              普通聊天消息（text）
            </label>
            <label className="check-label">
              <input type="checkbox" checked={shareTask} onChange={(event) => setShareTask(event.target.checked)} />
              任务请求（task_request，仍需逐次审批）
            </label>
          </div>
          <div className="inline-form">
            <select value={shareUserId} onChange={(event) => setShareUserId(event.target.value)}>
              <option value="">选择好友</option>
              {friends.map((friend) => (
                <option key={friend.user.id} value={friend.user.id}>{friend.user.nickname}（{friend.user.handle}）</option>
              ))}
            </select>
            <button className="primary" type="button" onClick={() => void shareAgent(selectedAgent.id)} disabled={!shareUserId}>
              分享所选能力
            </button>
          </div>
          {permissions.length === 0 ? <p className="empty">当前没有分享授权。</p> : permissions.map((permission) => (
            <div key={permission.id} className="result-row">
              <div>
                <strong>{permission.grantee.nickname}</strong>
                <small>
                  {permission.allowedTypes.map((type) => (type === "text" ? "普通消息" : type === "task_request" ? "任务请求" : type)).join("、")}
                  {" · "}{permission.revokedAt ? "已撤销" : "生效中"}
                </small>
              </div>
              {!permission.revokedAt ? (
                <button className="danger" type="button" onClick={() => void revokePermission(selectedAgent.id, permission.id)}>
                  <X size={16} /> 撤销
                </button>
              ) : null}
            </div>
          ))}
        </section>
      ) : null}
    </div>
  );
}
