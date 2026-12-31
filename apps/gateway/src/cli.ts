import type { ChildProcess } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { WebSocket } from "ws";
import type {
  DeviceRequestPollResponse,
  DiscoveredAgentReport,
  GatewayInboundEvent,
  GatewayOutboundEvent,
} from "@mesh/contracts";
import {
  LOCAL_AGENT_ADAPTERS_BY_KEY,
  adapterTimeoutMs,
  buildInvocation,
  detectLocalAgents,
  runCli,
  type DetectedAgent,
  type LocalAgentAdapter,
} from "./providers.js";

type AgentCommandConfig = {
  agentId: string;
  provider?: string;
  command: string;
  args?: string[];
  cwd?: string;
  timeoutMs?: number;
  /** 可选：审批通过后的任务执行命令；未配置时任务会明确失败，不会伪造执行成功。 */
  taskCommand?: string;
  taskArgs?: string[];
  taskCwd?: string;
  /** 本机允许任务使用的工具白名单；默认空数组（不允许任何工具）。 */
  allowedTools?: string[];
  taskTimeoutMs?: number;
};

type GatewayConfig = {
  apiUrl?: string;
  webUrl?: string;
  deviceName?: string;
  credentialsFile?: string;
  agents?: AgentCommandConfig[];
};

type GatewayCredentials = {
  apiUrl: string;
  deviceId: string;
  deviceToken: string;
};

type DeliverEvent = Extract<GatewayOutboundEvent, { kind: "deliver" }>;
type DeliverTaskEvent = Extract<GatewayOutboundEvent, { kind: "deliver_task" }>;
type TaskUpdateEvent = Extract<GatewayInboundEvent, { kind: "task_update" }>;

/** 自定义命令（gateway.config.json 显式配置）或内置自动发现适配器。 */
type RuntimeAgent = {
  agentId: string;
  provider: string;
  custom?: AgentCommandConfig;
  adapter?: LocalAgentAdapter;
  commandPath?: string;
};

const GATEWAY_VERSION = "0.1.0";
const MAX_TASK_OUTPUT = 65_536;
const MAX_TASK_ARTIFACT_BYTES = 5 * 1024 * 1024;
const MAX_TASK_ARTIFACTS = 5;
const DEFAULT_TASK_TIMEOUT_MS = 10 * 60 * 1000;
const ALLOWED_ARTIFACT_MIME = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "application/pdf",
  "text/plain",
]);
const runningTasks = new Map<
  string,
  { child: ChildProcess | null; cancelled: boolean; agentId: string }
>();
const finishedTasks = new Map<string, TaskUpdateEvent>();

const DEFAULT_API_URL = process.env.MESH_API_URL ?? "http://127.0.0.1:8787";
const DEFAULT_WEB_URL = process.env.MESH_WEB_URL ?? "http://127.0.0.1:5173";
const HEARTBEAT_INTERVAL_MS = 30_000;
const DISCOVERY_INTERVAL_MS = 60_000;
const RECONNECT_DELAY_MS = 5_000;
const PAIRING_POLL_INTERVAL_MS = 1_500;

function readArgument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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

async function requestJson<T>(
  url: string,
  options: { method?: string; payload?: unknown } = {},
): Promise<T> {
  const response = await fetch(url, {
    method: options.method ?? (options.payload === undefined ? "GET" : "POST"),
    headers: {
      Accept: "application/json",
      ...(options.payload !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: options.payload !== undefined ? JSON.stringify(options.payload) : undefined,
  });
  const body = (await response.json().catch(() => ({}))) as {
    message?: string;
    error_code?: string;
  };
  if (!response.ok) {
    const error = new Error(body.message ?? `请求失败：${response.status}`) as Error & {
      status?: number;
      errorCode?: string;
    };
    error.status = response.status;
    error.errorCode = body.error_code;
    throw error;
  }
  return body as T;
}

/** 旧流程：手动输入配对码完成设备绑定（保留兼容，支持 --pairing-code 或环境变量 MESH_PAIRING_CODE）。 */
async function completePairing(apiUrl: string, providedCode?: string): Promise<GatewayCredentials> {
  let code = providedCode?.trim();
  if (!code) {
    const readline = createInterface({ input: process.stdin, output: process.stdout });
    code = (await readline.question("输入 MESH 配对码：")).trim();
    readline.close();
  }
  if (!code) throw new Error("配对码不能为空");

  const result = await requestJson<{
    deviceId: string;
    deviceToken: string;
  }>(joinUrl(apiUrl, "/v1/devices/pairings/complete"), {
    method: "POST",
    payload: {
      code,
      deviceName: configDeviceName() ?? "本地 Gateway",
      platform: "local-cli",
    },
  });
  return {
    apiUrl,
    deviceId: result.deviceId,
    deviceToken: result.deviceToken,
  };
}

let configuredDeviceName: string | undefined;

function configDeviceName(): string | undefined {
  return configuredDeviceName;
}

/**
 * 免配对码接入：Gateway 创建设备接入请求并在本地轮询，用户在已登录的网页上点击“允许绑定”后
 * Gateway 自动取得设备凭证。权限确认始终发生在网页端，本机进程无法自行加入任何账号。
 */
async function requestDeviceAuthorization(
  apiUrl: string,
  config: GatewayConfig,
  webUrl: string,
): Promise<GatewayCredentials> {
  const deviceName = configuredDeviceName ?? os.hostname() ?? "本地 Gateway";
  const platform = `${process.platform}-${process.arch}`;
  const created = await requestJson<{ requestId: string; pollToken: string; expiresAt: string }>(
    joinUrl(apiUrl, "/v1/devices/requests"),
    {
      method: "POST",
      payload: { deviceName, platform, gatewayVersion: GATEWAY_VERSION },
    },
  );
  const approveUrl = `${webUrl.replace(/\/+$/, "")}/?bindDevice=${encodeURIComponent(created.requestId)}`;
  console.log("");
  console.log("首次运行：已向 MESH 发起设备接入请求，等待网页端允许绑定。");
  console.log(`  请在浏览器打开：${approveUrl}`);
  console.log("  （或登录 MESH 后进入「Agent 与设备」，在“待接入的本地设备”中点击“允许绑定”）");
  console.log(`  请求有效期至 ${new Date(created.expiresAt).toLocaleTimeString()}，等待授权中…`);

  const deadline = new Date(created.expiresAt).getTime();
  let lastNotice = Date.now();
  while (Date.now() <= deadline) {
    let status: DeviceRequestPollResponse;
    try {
      status = await requestJson<DeviceRequestPollResponse>(
        `${joinUrl(apiUrl, `/v1/devices/requests/${encodeURIComponent(created.requestId)}`)}?token=${encodeURIComponent(created.pollToken)}`,
      );
    } catch (error) {
      const httpStatus = (error as { status?: number }).status;
      if (httpStatus === 404 || httpStatus === 410) throw error;
      // API 暂时不可达时继续重试，直到请求过期。
      await sleep(2_000);
      continue;
    }
    if (status.status === "approved") {
      if (!status.deviceId || !status.deviceToken) {
        throw new Error("设备凭证已被领取；请重新启动 Gateway 发起新的接入请求");
      }
      console.log(`设备已通过网页端授权：${status.name ?? deviceName}`);
      return { apiUrl, deviceId: status.deviceId, deviceToken: status.deviceToken };
    }
    if (status.status === "denied") {
      throw new Error("设备接入请求已被网页端拒绝；重新启动 Gateway 可再次发起请求");
    }
    if (status.status === "expired") {
      throw new Error("设备接入请求已过期；请重新启动 Gateway 发起新的接入请求");
    }
    if (Date.now() - lastNotice >= 30_000) {
      console.log("仍在等待网页端授权…");
      lastNotice = Date.now();
    }
    await sleep(PAIRING_POLL_INTERVAL_MS);
  }
  throw new Error("设备接入请求已过期；请重新启动 Gateway 发起新的接入请求");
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

function sendTaskUpdate(socket: WebSocket, update: TaskUpdateEvent, remember = false): void {
  if (remember) finishedTasks.set(update.taskId, update);
  sendEvent(socket, update);
}

async function uploadTaskArtifact(
  credentials: Pick<GatewayCredentials, "apiUrl" | "deviceToken">,
  taskId: string,
  artifact: { fileName: string; mimeType: string; dataBase64: string },
): Promise<void> {
  const response = await fetch(
    joinUrl(credentials.apiUrl, `/v1/tasks/${encodeURIComponent(taskId)}/artifacts`),
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${credentials.deviceToken}`,
      },
      body: JSON.stringify(artifact),
    },
  );
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { message?: string };
    throw new Error(body.message ?? `产物上传失败：${response.status}`);
  }
}

type StructuredTaskOutput = {
  result?: string;
  artifacts?: Array<{ fileName?: string; mimeType?: string; path?: string }>;
};

/**
 * 自定义命令任务输出约定：
 * - 普通文本：直接作为结果文本；
 * - 以 `{` 开头的 JSON 对象：可包含 `result` 与 `artifacts`（文件路径需位于任务工作目录内），
 *   Gateway 会读取本机文件并通过设备凭证上传为任务产物（≤5 个、每个 ≤5MB、受支持类型）。
 */
async function buildTaskResult(
  stdout: string,
  agent: AgentCommandConfig,
  credentials: Pick<GatewayCredentials, "apiUrl" | "deviceToken">,
  taskId: string,
): Promise<string> {
  const trimmed = stdout.trim();
  if (trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return trimmed || "任务命令执行完成，但没有输出文本结果。";
    }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const structured = parsed as StructuredTaskOutput;
      const hasArtifacts = Array.isArray(structured.artifacts);
      const hasResult = typeof structured.result === "string";
      if (hasArtifacts || hasResult) {
        if (structured.artifacts !== undefined && !Array.isArray(structured.artifacts)) {
          throw Object.assign(new Error("artifacts 必须为数组"), { code: "TASK_ARTIFACT_INVALID" });
        }
        const items = structured.artifacts ?? [];
        if (items.length > MAX_TASK_ARTIFACTS) {
          throw Object.assign(new Error("产物数量超过上限"), { code: "TASK_ARTIFACT_INVALID" });
        }
        const baseDir = path.resolve(agent.taskCwd ?? agent.cwd ?? process.cwd());
        for (const item of items) {
          if (!item || typeof item.path !== "string" || !item.path.trim()) {
            throw Object.assign(new Error("产物缺少 path"), { code: "TASK_ARTIFACT_INVALID" });
          }
          const mimeType = (item.mimeType ?? "").toLowerCase();
          if (!ALLOWED_ARTIFACT_MIME.has(mimeType)) {
            throw Object.assign(new Error("产物类型不受支持"), { code: "TASK_ARTIFACT_INVALID" });
          }
          const resolved = path.resolve(baseDir, item.path);
          if (resolved !== baseDir && !resolved.startsWith(`${baseDir}${path.sep}`)) {
            throw Object.assign(new Error("产物路径越界"), { code: "TASK_ARTIFACT_INVALID" });
          }
          let data: Buffer;
          try {
            data = await readFile(resolved);
          } catch {
            throw Object.assign(new Error("产物文件不可读取"), { code: "TASK_ARTIFACT_INVALID" });
          }
          if (data.length === 0 || data.length > MAX_TASK_ARTIFACT_BYTES) {
            throw Object.assign(new Error("产物大小超出限制"), { code: "TASK_ARTIFACT_INVALID" });
          }
          const fileName =
            typeof item.fileName === "string" && item.fileName.trim()
              ? item.fileName.trim()
              : path.basename(resolved);
          try {
            await uploadTaskArtifact(credentials, taskId, {
              fileName,
              mimeType,
              dataBase64: data.toString("base64"),
            });
          } catch (error) {
            throw Object.assign(
              new Error(error instanceof Error ? error.message : "产物上传失败"),
              { code: "TASK_ARTIFACT_UPLOAD_FAILED" },
            );
          }
        }
        const result = typeof structured.result === "string" ? structured.result.trim() : "";
        if (result) return result;
        return items.length > 0
          ? `任务命令执行完成，并生成了 ${items.length} 个产物。`
          : "任务命令执行完成，但没有输出文本结果。";
      }
    }
  }
  return trimmed || "任务命令执行完成，但没有输出文本结果。";
}

function buildTaskPrompt(delivery: DeliverTaskEvent): string {
  const tools = delivery.scope.tools.length > 0 ? delivery.scope.tools.join("、") : "无";
  const paths = delivery.scope.allowedPaths.length > 0 ? delivery.scope.allowedPaths.join("、") : "未限定";
  return [
    "你正在通过 MESH 执行一项已由所有者批准的本地任务。请直接完成任务并输出最终结果。",
    `任务目标：${delivery.goal}`,
    `允许使用的工具：${tools}`,
    `允许访问的路径：${paths}`,
    `超时时间：${delivery.scope.timeoutSeconds} 秒`,
    "注意：不要访问任务范围之外的路径或执行未声明的工具；输出简明说明结果。",
  ].join("\n");
}

function cancelRunningTask(socket: WebSocket, taskId: string): void {
  const running = runningTasks.get(taskId);
  if (!running) return;
  running.cancelled = true;
  running.child?.kill();
  runningTasks.delete(taskId);
  sendTaskUpdate(
    socket,
    {
      kind: "task_update",
      taskId,
      agentId: running.agentId,
      state: "cancelled",
      errorCode: "CANCELLED_BY_REQUEST",
    },
    true,
  );
}

/** 执行一条消息（普通文本）并回传 ack 与 agent_reply；支持自定义命令与自动发现的内置适配器。 */
async function handleMessage(socket: WebSocket, delivery: DeliverEvent, agent: RuntimeAgent): Promise<void> {
  const reply = (state: "processing" | "failed", body: string, errorCode?: string) => {
    sendEvent(socket, {
      kind: "ack",
      messageId: delivery.messageId,
      state,
      ...(errorCode ? { errorCode } : {}),
    });
    sendEvent(socket, {
      kind: "agent_reply",
      messageId: delivery.messageId,
      conversationId: delivery.conversationId,
      agentId: delivery.agentId,
      body: body.trim().slice(0, 8000) || "本地 Agent 没有返回输出",
    });
  };

  let invocation: { file: string; args: string[]; stdin?: string; windowsVerbatimArguments?: boolean };
  let cwd: string | undefined;
  let timeoutMs: number;
  if (agent.custom) {
    invocation = {
      file: agent.custom.command,
      args: agent.custom.args ?? [],
      stdin: `${JSON.stringify(delivery)}\n`,
    };
    cwd = agent.custom.cwd;
    timeoutMs = agent.custom.timeoutMs ?? 120_000;
  } else {
    try {
      invocation = buildInvocation(agent.commandPath!, agent.adapter!, delivery.body);
    } catch (error) {
      reply("failed", `无法启动本地 Agent：${errorMessage(error)}`, "AGENT_UNSAFE_LAUNCH");
      return;
    }
    timeoutMs = agent.adapter!.timeoutMs ?? 120_000;
  }

  const outcome = await runCli(
    { file: invocation.file, args: invocation.args, windowsVerbatimArguments: invocation.windowsVerbatimArguments },
    { input: invocation.stdin, timeoutMs, cwd },
  );
  if (outcome.spawnError) {
    reply("failed", `无法启动本地 Agent：${outcome.spawnError.message}`, "AGENT_SPAWN_FAILED");
    return;
  }
  if (outcome.timedOut) {
    reply("failed", "本地 Agent 执行超时。", "AGENT_TIMEOUT");
    return;
  }
  if (outcome.code !== 0) {
    const detail = (outcome.stderr || outcome.stdout).trim().slice(0, 2000) || `退出码 ${outcome.code}`;
    reply("failed", `本地 Agent 执行失败：${detail}`, "AGENT_EXIT_NONZERO");
    return;
  }
  const body = outcome.stdout.trim() || (outcome.stderr.trim() ? `本地 Agent 执行失败：${outcome.stderr.trim()}` : "");
  reply("processing", body);
}

/** 执行审批通过后的任务；支持自定义 taskCommand（含产物上传）与内置适配器。 */
async function handleTask(
  socket: WebSocket,
  delivery: DeliverTaskEvent,
  agent: RuntimeAgent,
  credentials: Pick<GatewayCredentials, "apiUrl" | "deviceToken">,
): Promise<void> {
  const settled = finishedTasks.get(delivery.taskId);
  if (settled) {
    sendEvent(socket, settled);
    return;
  }
  if (runningTasks.has(delivery.taskId)) return;
  const fail = (errorCode: string, resultBody?: string) => {
    sendTaskUpdate(
      socket,
      {
        kind: "task_update",
        taskId: delivery.taskId,
        agentId: delivery.agentId,
        state: "failed",
        errorCode,
        ...(resultBody ? { resultBody } : {}),
      },
      true,
    );
  };

  const requestedTools = delivery.scope.tools ?? [];
  let invocation: { file: string; args: string[]; stdin?: string; windowsVerbatimArguments?: boolean };
  let cwd: string | undefined;
  let timeoutMs: number;
  let custom: AgentCommandConfig | undefined;

  if (agent.custom) {
    custom = agent.custom;
    if (!custom.taskCommand) {
      fail("TASK_EXECUTION_NOT_CONFIGURED");
      return;
    }
    const allowedTools = new Set(custom.allowedTools ?? []);
    if (requestedTools.some((tool) => !allowedTools.has(tool))) {
      fail("TASK_TOOL_NOT_ALLOWED");
      return;
    }
    timeoutMs = Math.min(
      Math.max(5, delivery.scope.timeoutSeconds || 120) * 1000,
      custom.taskTimeoutMs ?? DEFAULT_TASK_TIMEOUT_MS,
    );
    invocation = {
      file: custom.taskCommand,
      args: custom.taskArgs ?? [],
      stdin: `${JSON.stringify({
        taskId: delivery.taskId,
        goal: delivery.goal,
        scope: delivery.scope,
        expiresAt: delivery.expiresAt,
      })}\n`,
    };
    cwd = custom.taskCwd ?? custom.cwd;
  } else {
    const adapter = agent.adapter!;
    const allowedTools = new Set(adapter.allowedTools ?? []);
    if (requestedTools.some((tool) => !allowedTools.has(tool))) {
      fail("TASK_TOOL_NOT_ALLOWED");
      return;
    }
    timeoutMs = Math.min(
      Math.max(5, delivery.scope.timeoutSeconds || 120) * 1000,
      adapterTimeoutMs(adapter),
    );
    try {
      invocation = buildInvocation(agent.commandPath!, adapter, buildTaskPrompt(delivery));
    } catch (error) {
      fail((error as { code?: string }).code ?? "AGENT_UNSAFE_LAUNCH");
      return;
    }
  }

  sendEvent(socket, {
    kind: "task_update",
    taskId: delivery.taskId,
    agentId: delivery.agentId,
    state: "processing",
  });

  const state: { child: ChildProcess | null; cancelled: boolean; agentId: string } = {
    child: null,
    cancelled: false,
    agentId: delivery.agentId,
  };
  runningTasks.set(delivery.taskId, state);

  const outcome = await runCli(
    { file: invocation.file, args: invocation.args, windowsVerbatimArguments: invocation.windowsVerbatimArguments },
    {
      input: invocation.stdin,
      timeoutMs,
      cwd,
      onChild: (child) => {
        state.child = child;
      },
    },
  );
  // 任务被取消时 cancelRunningTask 已回传终态并移除运行记录。
  if (!runningTasks.has(delivery.taskId)) return;
  runningTasks.delete(delivery.taskId);

  if (outcome.spawnError) {
    fail("AGENT_SPAWN_FAILED");
    return;
  }
  if (outcome.timedOut) {
    fail("TASK_TIMEOUT");
    return;
  }
  if (outcome.code !== 0) {
    const detail = (outcome.stdout || outcome.stderr).trim().slice(0, 2000);
    fail("AGENT_EXIT_NONZERO", detail || undefined);
    return;
  }

  if (custom) {
    let resultBody: string;
    try {
      resultBody = await buildTaskResult(outcome.stdout, custom, credentials, delivery.taskId);
    } catch (error) {
      const codeValue = (error as { code?: string }).code ?? "TASK_ARTIFACT_UPLOAD_FAILED";
      fail(codeValue);
      return;
    }
    sendTaskUpdate(
      socket,
      {
        kind: "task_update",
        taskId: delivery.taskId,
        agentId: delivery.agentId,
        state: "completed",
        resultBody,
      },
      true,
    );
    return;
  }

  const resultBody = outcome.stdout.trim().slice(0, MAX_TASK_OUTPUT) || "任务命令执行完成，但没有输出文本结果。";
  sendTaskUpdate(
    socket,
    {
      kind: "task_update",
      taskId: delivery.taskId,
      agentId: delivery.agentId,
      state: "completed",
      resultBody,
    },
    true,
  );
}

/**
 * 建立一次 Gateway WebSocket 连接并处理事件，连接结束时返回原因。
 * "unauthorized" 表示设备凭证失效/被撤销，不应继续自动重连。
 */
function runConnection(
  credentials: GatewayCredentials,
  configAgents: Map<string, AgentCommandConfig>,
): Promise<"closed" | "unauthorized"> {
  return new Promise((resolve) => {
    const socket = new WebSocket(gatewaySocketUrl(credentials.apiUrl, credentials.deviceToken));
    const assigned = new Map<string, { agentId: string; provider: string }>();
    const detected = new Map<string, DetectedAgent>();
    const runtime = new Map<string, RuntimeAgent>();
    const online = new Set<string>();
    let gotReady = false;
    let settled = false;
    let scanning = false;
    let heartbeatTimer: NodeJS.Timeout | null = null;
    let discoveryTimer: NodeJS.Timeout | null = null;

    const finish = (reason: "closed" | "unauthorized") => {
      if (settled) return;
      settled = true;
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (discoveryTimer) clearInterval(discoveryTimer);
      for (const [taskId, task] of Array.from(runningTasks.entries())) {
        task.cancelled = true;
        task.child?.kill();
        runningTasks.delete(taskId);
      }
      resolve(reason);
    };

    function resolveRuntime(agentId: string): RuntimeAgent | null {
      const entry = assigned.get(agentId);
      const custom = configAgents.get(agentId);
      if (custom) {
        return { agentId, provider: entry?.provider ?? custom.provider ?? "custom", custom };
      }
      if (!entry) return null;
      const key = entry.provider.trim().toLowerCase();
      const adapter = LOCAL_AGENT_ADAPTERS_BY_KEY.get(key);
      if (!adapter) return null;
      const found = detected.get(key);
      // 仅通过 CLI 检测到的条目可被无头调用；仅识别到桌面/IDE 应用时不做错误调用。
      if (!found || found.source !== "cli") return null;
      return { agentId, provider: key, adapter, commandPath: found.commandPath };
    }

    function syncOnlineAgents(): void {
      for (const agentId of Array.from(runtime.keys())) {
        if (!assigned.has(agentId)) {
          runtime.delete(agentId);
          if (online.delete(agentId)) {
            sendEvent(socket, { kind: "agent_status", agentId, status: "offline" });
          }
        }
      }
      for (const agentId of assigned.keys()) {
        const resolved = resolveRuntime(agentId);
        if (resolved) {
          runtime.set(agentId, resolved);
          if (!online.has(agentId)) {
            online.add(agentId);
            sendEvent(socket, { kind: "agent_status", agentId, status: "online" });
          }
        } else if (online.delete(agentId)) {
          runtime.delete(agentId);
          sendEvent(socket, { kind: "agent_status", agentId, status: "offline" });
        }
      }
    }

    async function scanAndReport(): Promise<void> {
      if (scanning || socket.readyState !== WebSocket.OPEN) return;
      scanning = true;
      try {
        const agents = await detectLocalAgents();
        if (socket.readyState !== WebSocket.OPEN) return;
        detected.clear();
        for (const agent of agents) detected.set(agent.key, agent);
        const reports: DiscoveredAgentReport[] = agents.map(({ key, label, commandPath, version }) => ({
          key,
          label,
          commandPath,
          version,
        }));
        sendEvent(socket, { kind: "device_discovery", agents: reports });
        if (agents.length > 0) {
          console.log(`本机检测到 ${agents.length} 个可绑定 Agent：${agents.map((agent) => agent.label).join("、")}`);
        } else {
          console.log("本机暂未检测到受支持的 Agent CLI（如 claude、codex、opencode、gemini 等）。");
        }
        syncOnlineAgents();
      } catch (error) {
        console.error(`扫描本地 Agent 失败：${errorMessage(error)}`);
      } finally {
        scanning = false;
      }
    }

    socket.on("open", () => {
      console.log(`Gateway 已连接：${credentials.apiUrl}`);
      heartbeatTimer = setInterval(() => sendEvent(socket, { kind: "heartbeat" }), HEARTBEAT_INTERVAL_MS);
      discoveryTimer = setInterval(() => {
        void scanAndReport();
      }, DISCOVERY_INTERVAL_MS);
      discoveryTimer.unref?.();
    });

    socket.on("message", (raw: unknown) => {
      let event: GatewayOutboundEvent;
      try {
        event = JSON.parse(String(raw)) as GatewayOutboundEvent;
      } catch {
        return;
      }
      if (event.kind === "ready") {
        gotReady = true;
        assigned.clear();
        for (const agent of event.agents ?? []) {
          assigned.set(agent.agentId, { agentId: agent.agentId, provider: agent.provider });
        }
        // 兼容旧版 gateway.config.json：显式配置的自定义 Agent 即使未出现在服务端分配列表也可运行。
        for (const [agentId, config] of configAgents) {
          if (!assigned.has(agentId)) {
            assigned.set(agentId, { agentId, provider: config.provider ?? "custom" });
          }
        }
        void scanAndReport();
        return;
      }
      if (event.kind === "rescan_agents") {
        void scanAndReport();
        return;
      }
      if (event.kind === "agent_assigned") {
        assigned.set(event.agentId, { agentId: event.agentId, provider: event.provider });
        syncOnlineAgents();
        const key = event.provider.trim().toLowerCase();
        if (!runtime.has(event.agentId) && LOCAL_AGENT_ADAPTERS_BY_KEY.has(key) && !detected.has(key)) {
          void scanAndReport();
        }
        return;
      }
      if (event.kind === "agent_unassigned") {
        assigned.delete(event.agentId);
        for (const [taskId, task] of Array.from(runningTasks.entries())) {
          if (task.agentId === event.agentId) cancelRunningTask(socket, taskId);
        }
        syncOnlineAgents();
        return;
      }
      if (event.kind === "deliver_task") {
        const agent = runtime.get(event.agentId);
        if (!agent) {
          sendTaskUpdate(
            socket,
            {
              kind: "task_update",
              taskId: event.taskId,
              agentId: event.agentId,
              state: "failed",
              errorCode: "AGENT_NOT_CONFIGURED",
            },
            true,
          );
          return;
        }
        void handleTask(socket, event, agent, credentials);
        return;
      }
      if (event.kind === "cancel_task") {
        cancelRunningTask(socket, event.taskId);
        return;
      }
      if (event.kind === "deliver") {
        sendEvent(socket, {
          kind: "ack",
          messageId: event.messageId,
          state: "delivered_to_gateway",
        });
        const agent = runtime.get(event.agentId);
        if (!agent) {
          sendEvent(socket, {
            kind: "ack",
            messageId: event.messageId,
            state: "failed",
            errorCode: "AGENT_NOT_CONFIGURED",
          });
          return;
        }
        void handleMessage(socket, event, agent);
      }
    });

    socket.on("close", (code) => {
      if (!gotReady && code === 1008) {
        finish("unauthorized");
        return;
      }
      finish("closed");
    });

    socket.on("error", (error) => {
      console.error(`Gateway 连接错误：${error.message}`);
    });
  });
}

async function main(): Promise<void> {
  const configPath = path.resolve(
    readArgument("--config") ?? process.env.MESH_GATEWAY_CONFIG ?? "gateway.config.json",
  );
  const config = await loadConfig(configPath);
  const apiUrl = config.apiUrl ?? readArgument("--api") ?? DEFAULT_API_URL;
  const webUrl = readArgument("--web") ?? config.webUrl ?? DEFAULT_WEB_URL;
  configuredDeviceName = config.deviceName ?? process.env.MESH_DEVICE_NAME;
  const credentialsFile = credentialsPathFor(configPath, config);

  let credentials = await loadCredentials(credentialsFile);
  if (!credentials) {
    const pairingCode = readArgument("--pairing-code") ?? process.env.MESH_PAIRING_CODE;
    credentials = pairingCode
      ? await completePairing(apiUrl, pairingCode)
      : await requestDeviceAuthorization(apiUrl, config, webUrl);
    await saveCredentials(credentialsFile, credentials);
  }

  const configAgents = new Map(
    (config.agents ?? []).map((agent) => [agent.agentId, agent]),
  );

  for (;;) {
    const reason = await runConnection(credentials, configAgents);
    if (reason === "unauthorized") {
      throw new Error("设备凭证无效或已被撤销；请删除凭证文件后重新运行 Gateway 完成设备接入");
    }
    console.log(`Gateway 连接已关闭，${RECONNECT_DELAY_MS / 1000} 秒后重连。`);
    await sleep(RECONNECT_DELAY_MS);
  }
}

main().catch((error) => {
  console.error(errorMessage(error));
  process.exitCode = 1;
});
