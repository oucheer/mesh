import { spawn } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { WebSocket } from "ws";
import type {
  GatewayInboundEvent,
  GatewayOutboundEvent,
} from "@mesh/contracts";

type AgentCommandConfig = {
  agentId: string;
  provider?: string;
  command: string;
  args?: string[];
  cwd?: string;
  timeoutMs?: number;
};

type GatewayConfig = {
  apiUrl?: string;
  credentialsFile?: string;
  agents?: AgentCommandConfig[];
};

type GatewayCredentials = {
  apiUrl: string;
  deviceId: string;
  deviceToken: string;
};

type DeliverEvent = Extract<GatewayOutboundEvent, { kind: "deliver" }>;

const DEFAULT_API_URL = process.env.MESH_API_URL ?? "http://127.0.0.1:8787";
const HEARTBEAT_INTERVAL_MS = 30_000;

function readArgument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function joinUrl(base: string, pathname: string): string {
  return new URL(pathname, base.endsWith("/") ? base : `${base}/`).toString();
}

function credentialsPathFor(configPath: string, config: GatewayConfig): string {
  if (config.credentialsFile) return path.resolve(config.credentialsFile);
  return `${path.resolve(configPath)}.credentials.json`;
}

async function loadConfig(configPath: string): Promise<GatewayConfig> {
  try {
    return JSON.parse(await readFile(configPath, "utf8")) as GatewayConfig;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`无法读取 Gateway 配置 ${configPath}`);
  }
}

async function loadCredentials(
  credentialsFile: string,
): Promise<GatewayCredentials | null> {
  try {
    const credentials = JSON.parse(
      await readFile(credentialsFile, "utf8"),
    ) as GatewayCredentials;
    if (credentials.apiUrl && credentials.deviceId && credentials.deviceToken) {
      return credentials;
    }
    return null;
  } catch {
    return null;
  }
}

async function saveCredentials(
  credentialsFile: string,
  credentials: GatewayCredentials,
): Promise<void> {
  await mkdir(path.dirname(credentialsFile), { recursive: true });
  await writeFile(credentialsFile, `${JSON.stringify(credentials, null, 2)}\n`, {
    encoding: "utf8",
  });
}

async function request<T>(url: string, payload: unknown): Promise<T> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const body = (await response.json().catch(() => ({}))) as { message?: string };
  if (!response.ok) {
    throw new Error(body.message ?? `请求失败：${response.status}`);
  }
  return body as T;
}

async function completePairing(apiUrl: string): Promise<GatewayCredentials> {
  const readline = createInterface({ input: process.stdin, output: process.stdout });
  const code = (await readline.question("输入 MESH 配对码：")).trim();
  readline.close();
  if (!code) throw new Error("配对码不能为空");

  const result = await request<{
    deviceId: string;
    deviceToken: string;
  }>(joinUrl(apiUrl, "/v1/devices/pairings/complete"), {
    code,
    deviceName: "本地 Gateway",
    platform: "local-cli",
  });
  return {
    apiUrl,
    deviceId: result.deviceId,
    deviceToken: result.deviceToken,
  };
}

function gatewaySocketUrl(apiUrl: string, deviceToken: string): string {
  const url = new URL(joinUrl(apiUrl, "/v1/ws/gateway"));
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("token", deviceToken);
  return url.toString();
}

function sendEvent(socket: WebSocket, event: GatewayInboundEvent): void {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(event));
  }
}

async function runAgent(
  socket: WebSocket,
  delivery: DeliverEvent,
  commandConfig: AgentCommandConfig,
): Promise<void> {
  const timeoutMs = commandConfig.timeoutMs ?? 120_000;
  let stdout = "";
  let stderr = "";
  let settled = false;

  return new Promise((resolve) => {
    const child = spawn(commandConfig.command, commandConfig.args ?? [], {
      cwd: commandConfig.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const timer = setTimeout(() => child.kill(), timeoutMs);

    const finish = (body: string, failed = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sendEvent(socket, {
        kind: "ack",
        messageId: delivery.messageId,
        state: failed ? "failed" : "processing",
      });
      const replyBody = body.trim().slice(0, 8000) || "本地 Agent 没有返回输出";
      sendEvent(socket, {
        kind: "agent_reply",
        messageId: delivery.messageId,
        conversationId: delivery.conversationId,
        agentId: delivery.agentId,
        body: replyBody,
      });
      resolve();
    };

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
      if (stdout.length > 65_536) stdout = stdout.slice(-65_536);
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
      if (stderr.length > 16_384) stderr = stderr.slice(-16_384);
    });
    child.on("error", (error) => finish(`无法启动本地 Agent：${error.message}`, true));
    child.on("close", () => finish(stdout || (stderr ? `本地 Agent 执行失败：${stderr}` : "")));

    child.stdin?.end(`${JSON.stringify(delivery)}\n`);
  });
}

async function main(): Promise<void> {
  const configPath = path.resolve(
    readArgument("--config") ?? process.env.MESH_GATEWAY_CONFIG ?? "gateway.config.json",
  );
  const config = await loadConfig(configPath);
  const apiUrl = config.apiUrl ?? readArgument("--api") ?? DEFAULT_API_URL;
  const credentialsFile = credentialsPathFor(configPath, config);
  const credentials = (await loadCredentials(credentialsFile))
    ?? (await completePairing(apiUrl));
  await saveCredentials(credentialsFile, credentials);

  const agentsByAgentId = new Map(
    (config.agents ?? []).map((agent) => [agent.agentId, agent]),
  );
  const socket = new WebSocket(gatewaySocketUrl(credentials.apiUrl, credentials.deviceToken));

  socket.on("open", () => {
    console.log(`Gateway 已连接：${credentials.apiUrl}`);
    const heartbeat = setInterval(() => sendEvent(socket, { kind: "heartbeat" }), HEARTBEAT_INTERVAL_MS);

    socket.on("message", (raw: unknown) => {
      let event: GatewayOutboundEvent;
      try {
        event = JSON.parse(String(raw)) as GatewayOutboundEvent;
      } catch {
        return;
      }
      if (event.kind === "ready") {
        for (const agent of agentsByAgentId.values()) {
          sendEvent(socket, { kind: "agent_status", agentId: agent.agentId, status: "online" });
        }
        return;
      }
      if (event.kind === "deliver") {
        sendEvent(socket, {
          kind: "ack",
          messageId: event.messageId,
          state: "delivered_to_gateway",
        });
        const agent = agentsByAgentId.get(event.agentId);
        if (!agent) {
          sendEvent(socket, {
            kind: "ack",
            messageId: event.messageId,
            state: "failed",
            errorCode: "AGENT_NOT_CONFIGURED",
          });
          return;
        }
        void runAgent(socket, event, agent);
      }
    });

    socket.on("close", () => {
      clearInterval(heartbeat);
      console.log("Gateway 连接已关闭，5 秒后重连。");
      setTimeout(() => {
        process.exitCode = 75;
        process.exit();
      }, 5000);
    });
  });

  socket.on("error", (error) => {
    console.error(`Gateway 连接错误：${error.message}`);
  });
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
