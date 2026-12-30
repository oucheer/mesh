import { useCallback, useEffect, useState } from "react";
import { Bot, Plus, RefreshCw, Trash2, X } from "lucide-react";
import { ApiError, api, get, post } from "../api";
import type { AgentPermissionSummary, AgentSummary, DeviceSummary, FriendEntry } from "../types";
import type { ClientEvent } from "@mesh/contracts";
import { KNOWN_PROVIDER_METADATA } from "@mesh/contracts";

type Props = { incoming: ClientEvent | null };

export function AgentsPage({ incoming }: Props) {
  const [agents, setAgents] = useState<AgentSummary[]>([]);
  const [devices, setDevices] = useState<DeviceSummary[]>([]);
  const [friends, setFriends] = useState<FriendEntry[]>([]);
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [permissions, setPermissions] = useState<AgentPermissionSummary[]>([]);
  const [agentName, setAgentName] = useState("");
  const [provider, setProvider] = useState("local");
  const [deviceName, setDeviceName] = useState("");
  const [devicePlatform, setDevicePlatform] = useState("local");
  const [selectedDevice, setSelectedDevice] = useState("");
  const [shareUserId, setShareUserId] = useState("");
  const [pairing, setPairing] = useState<{ pairingCode: string; expiresAt: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [agentList, deviceList, friendList] = await Promise.all([
        get<AgentSummary[]>("/agents"),
        get<DeviceSummary[]>("/devices"),
        get<FriendEntry[]>("/friends"),
      ]);
      setAgents(agentList);
      setDevices(deviceList);
      setFriends(friendList);
      if (!selectedAgentId && agentList.length > 0) setSelectedAgentId(agentList[0]!.id);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "Agent 数据加载失败");
    }
  }, [selectedAgentId]);

  const loadPermissions = useCallback(async (agentId: string) => {
    try {
      setPermissions(await get<AgentPermissionSummary[]>(`/agents/${agentId}/permissions`));
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "授权数据加载失败");
    }
  }, []);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (incoming?.kind === "agent.updated") void load();
  }, [incoming, load]);
  useEffect(() => {
    if (selectedAgentId) void loadPermissions(selectedAgentId);
    else setPermissions([]);
  }, [selectedAgentId, loadPermissions]);

  async function createAgent(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    try {
      const agent = await post<AgentSummary>("/agents", {
        displayName: agentName,
        provider: provider.trim().toLowerCase() || "local",
        ...(selectedDevice ? { deviceId: selectedDevice } : {}),
      });
      setAgentName("");
      setSelectedAgentId(agent.id);
      await load();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "Agent 创建失败");
    }
  }

  async function createPairing(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    try {
      setPairing(await post<{ pairingCode: string; expiresAt: string }>("/devices/pairings", {
        deviceName: deviceName || "本地 Gateway",
        platform: devicePlatform,
      }));
      setDeviceName("");
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "配对请求失败");
    }
  }

  async function toggleDefault(agent: AgentSummary) {
    try {
      await api(`/agents/${agent.id}`, { method: "PATCH", body: JSON.stringify({ isDefaultReceiver: !agent.isDefaultReceiver }) });
      await load();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "更新失败");
    }
  }

  async function deleteAgent(agentId: string) {
    if (!window.confirm("删除 Agent 将撤销所有分享，确定继续？")) return;
    try {
      await api(`/agents/${agentId}`, { method: "DELETE" });
      setSelectedAgentId(null);
      await load();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "删除失败");
    }
  }

  async function revokeDevice(deviceId: string) {
    if (!window.confirm("撤销设备会使连接凭证立即失效，确定继续？")) return;
    try {
      await api(`/devices/${deviceId}`, { method: "DELETE" });
      await load();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "撤销失败");
    }
  }

  async function shareAgent(agentId: string) {
    if (!shareUserId) return;
    try {
      await post(`/agents/${agentId}/permissions`, { userId: shareUserId, allowedTypes: ["text"] });
      setShareUserId("");
      await loadPermissions(agentId);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "分享失败");
    }
  }

  async function revokePermission(agentId: string, permissionId: string) {
    try {
      await api(`/agents/${agentId}/permissions/${permissionId}`, { method: "DELETE" });
      await loadPermissions(agentId);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "撤销失败");
    }
  }

  const selectedAgent = agents.find((agent) => agent.id === selectedAgentId);
  const providerLabel = (value: string) => KNOWN_PROVIDER_METADATA[value]?.label ?? value;

  return (
    <div className="page">
      <header className="page-header">
        <h1>Agent 与设备</h1>
        <p>{agents.length} 个 Agent · {devices.length} 台设备</p>
      </header>
      {error ? <p className="error-text">{error}</p> : null}
      <section className="panel">
        <h2>添加 Agent</h2>
        <form className="inline-form" onSubmit={createAgent}>
          <input value={agentName} onChange={(event) => setAgentName(event.target.value)} placeholder="Agent 显示名" required />
          <input
            value={provider}
            onChange={(event) => setProvider(event.target.value)}
            list="agent-provider-options"
            placeholder="Provider 标识"
            required
          />
          <select value={selectedDevice} onChange={(event) => setSelectedDevice(event.target.value)}>
            <option value="">暂不绑定设备</option>
            {devices.filter((device) => device.status === "active").map((device) => (
              <option key={device.id} value={device.id}>{device.name}</option>
            ))}
          </select>
          <button className="primary" type="submit"><Plus size={16} /> 添加 Agent</button>
        </form>
        <datalist id="agent-provider-options">
          {Object.keys(KNOWN_PROVIDER_METADATA).map((option) => (
            <option key={option} value={option} />
          ))}
          <option value="local" />
        </datalist>
      </section>
      <section className="panel">
        <h2>Agent 列表</h2>
        {agents.length === 0 ? <p className="empty">还没有 Agent。</p> : agents.map((agent) => (
          <div key={agent.id} className={agent.id === selectedAgentId ? "result-row active" : "result-row"}>
            <span className="avatar"><Bot size={16} /></span>
            <div>
              <strong>{agent.displayName}</strong>
              <small>{providerLabel(agent.provider)} · {agent.status === "online" ? "在线" : "离线"}{agent.isDefaultReceiver ? " · 默认接收" : ""}</small>
            </div>
            <div className="actions">
              <button className="ghost" type="button" onClick={() => setSelectedAgentId(agent.id)}>管理</button>
              <button className="ghost" type="button" onClick={() => void toggleDefault(agent)}>{agent.isDefaultReceiver ? "取消默认" : "设为默认"}</button>
              <button className="danger" type="button" onClick={() => void deleteAgent(agent.id)}><Trash2 size={16} /> 删除</button>
            </div>
          </div>
        ))}
      </section>
      <section className="panel">
        <h2>Gateway 配对</h2>
        <form className="inline-form" onSubmit={createPairing}>
          <input value={deviceName} onChange={(event) => setDeviceName(event.target.value)} placeholder="设备名称" />
          <input value={devicePlatform} onChange={(event) => setDevicePlatform(event.target.value)} placeholder="平台" />
          <button className="primary" type="button" onClick={createPairing}><Plus size={16} /> 生成配对码</button>
        </form>
        {pairing ? (
          <div className="pairing-code">
            <strong>{pairing.pairingCode}</strong>
            <small>有效期至 {new Date(pairing.expiresAt).toLocaleTimeString()}</small>
          </div>
        ) : null}
        {devices.length === 0 ? <p className="empty">还没有已绑定设备。</p> : devices.map((device) => (
          <div key={device.id} className="result-row">
            <div>
              <strong>{device.name}</strong>
              <small>{device.platform} · {device.status === "active" ? "有效" : "已撤销"} · {device.agentCount} 个 Agent</small>
            </div>
            {device.status === "active" ? (
              <button className="danger" type="button" onClick={() => void revokeDevice(device.id)}><X size={16} /> 撤销</button>
            ) : null}
          </div>
        ))}
      </section>
      {selectedAgent ? (
        <section className="panel">
          <h2>分享 {selectedAgent.displayName}</h2>
          <div className="inline-form">
            <select value={shareUserId} onChange={(event) => setShareUserId(event.target.value)}>
              <option value="">选择好友</option>
              {friends.map((friend) => (
                <option key={friend.user.id} value={friend.user.id}>{friend.user.nickname}（{friend.user.handle}）</option>
              ))}
            </select>
            <button className="primary" type="button" onClick={() => void shareAgent(selectedAgent.id)} disabled={!shareUserId}>
              仅允许普通消息
            </button>
          </div>
          {permissions.length === 0 ? <p className="empty">当前没有分享授权。</p> : permissions.map((permission) => (
            <div key={permission.id} className="result-row">
              <div>
                <strong>{permission.grantee.nickname}</strong>
                <small>{permission.allowedTypes.join(", ")} · {permission.revokedAt ? "已撤销" : "生效中"}</small>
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
