# 本地 Gateway CLI

Gateway 是本地 Agent 的出站连接代理。它不限制 Agent 厂商：只要本机命令能从 stdin 读取一行 JSON，并从 stdout 返回文本，就可以作为一个自定义 Provider 接入。命令配置只保存在本机，远端好友消息不能选择或修改命令。

Gateway 使用一次性配对码完成设备绑定，然后通过 API 的 `/v1/ws/gateway` 长连接接收消息。命令配置只保存在本机，远端好友消息不能选择或修改命令。

```powershell
pnpm --filter @mesh/gateway dev -- --config gateway.config.json
```

配置示例：

```json
{
  "apiUrl": "http://127.0.0.1:8787",
  "agents": [
    {
      "agentId": "替换为 MESH Agent ID",
      "provider": "my-agent",
      "command": "D:/Apps/my-agent/agent.exe",
      "args": ["--stdio"],
      "timeoutMs": 120000
    }
  ]
}
```

Gateway 会把投递事件序列化为一行 JSON 写入子进程 stdin，并把子进程 stdout 作为 `agent_reply` 回传。首次启动会提示输入配对码，生成的设备凭证保存在配置文件旁边的 `.credentials.json`。该凭证等同于本机设备身份，必须由仓库 gitignore 排除，不要提交或共享。
