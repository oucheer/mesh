import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

/**
 * 本地 Agent CLI 适配表（参考 Orca 的“已安装本地 Agent 自动发现”思路）。
 * 只列出各 CLI 官方文档中的非交互调用方式；运行仍使用用户本机已登录的 CLI 与订阅，
 * Gateway 不保存任何厂商凭证，也不替用户开启跳过审批的危险参数。
 */
export type LocalAgentAdapter = {
  key: string;
  label: string;
  binaries: string[];
  /** stdin：提示词写入 stdin（最安全，Windows 下无需经过 cmd 解析）；arg：提示词作为参数传入。 */
  promptMode: "stdin" | "arg";
  /** 普通消息 / 任务执行参数；promptMode=stdin 时 prompt 忽略。 */
  args: (prompt: string) => string[];
  versionArgs?: string[];
  /** 自动绑定后允许任务声明的工具白名单（任务仍需所有者审批后才会投递）。 */
  allowedTools?: string[];
  timeoutMs?: number;
};

const DEFAULT_TASK_TIMEOUT_MS = 10 * 60 * 1000;

export const LOCAL_AGENT_ADAPTERS: LocalAgentAdapter[] = [
  {
    key: "claude_code",
    label: "Claude Code",
    binaries: ["claude"],
    promptMode: "stdin",
    args: () => ["-p"],
    versionArgs: ["--version"],
    allowedTools: ["read_files", "shell"],
  },
  {
    key: "codex",
    label: "Codex",
    binaries: ["codex"],
    promptMode: "stdin",
    args: () => ["exec", "--skip-git-repo-check", "-"],
    versionArgs: ["--version"],
    allowedTools: ["read_files", "shell"],
  },
  {
    key: "opencode",
    label: "OpenCode",
    binaries: ["opencode"],
    promptMode: "arg",
    args: (prompt) => ["run", "--", prompt],
    versionArgs: ["--version"],
    allowedTools: ["read_files", "shell"],
  },
  {
    key: "gemini",
    label: "Gemini CLI",
    binaries: ["gemini"],
    promptMode: "arg",
    args: (prompt) => ["-p", prompt],
    versionArgs: ["--version"],
    allowedTools: ["read_files", "shell"],
  },
  {
    key: "cursor",
    label: "Cursor",
    binaries: ["cursor-agent"],
    promptMode: "arg",
    args: (prompt) => ["-p", prompt],
    versionArgs: ["--version"],
    allowedTools: ["read_files", "shell"],
  },
  {
    key: "qwen",
    label: "Qwen Code",
    binaries: ["qwen"],
    promptMode: "arg",
    args: (prompt) => ["-p", prompt],
    versionArgs: ["--version"],
    allowedTools: ["read_files", "shell"],
  },
  {
    key: "aider",
    label: "Aider",
    binaries: ["aider"],
    promptMode: "arg",
    args: (prompt) => ["--message", prompt],
    versionArgs: ["--version"],
    allowedTools: ["read_files", "shell"],
  },
  {
    key: "copilot",
    label: "GitHub Copilot",
    binaries: ["copilot"],
    promptMode: "arg",
    args: (prompt) => ["-p", prompt],
    versionArgs: ["--version"],
    allowedTools: ["read_files", "shell"],
  },
  {
    key: "goose",
    label: "Goose",
    binaries: ["goose"],
    promptMode: "arg",
    args: (prompt) => ["run", "--text", prompt],
    versionArgs: ["--version"],
    allowedTools: ["read_files", "shell"],
  },
  {
    key: "amp",
    label: "Amp",
    binaries: ["amp"],
    promptMode: "arg",
    args: (prompt) => ["-x", prompt],
    versionArgs: ["--version"],
    allowedTools: ["read_files", "shell"],
  },
  {
    key: "droid",
    label: "Droid",
    binaries: ["droid"],
    promptMode: "arg",
    args: (prompt) => ["exec", prompt],
    versionArgs: ["--version"],
    allowedTools: ["read_files", "shell"],
  },
  {
    key: "kiro",
    label: "Kiro",
    binaries: ["kiro-cli"],
    promptMode: "arg",
    args: (prompt) => ["chat", "--no-interactive", prompt],
    versionArgs: ["--version"],
    allowedTools: ["read_files", "shell"],
  },
  {
    key: "crush",
    label: "Crush",
    binaries: ["crush"],
    promptMode: "arg",
    args: (prompt) => ["run", prompt],
    versionArgs: ["--version"],
    allowedTools: ["read_files", "shell"],
  },
  {
    key: "cline",
    label: "Cline",
    binaries: ["cline"],
    promptMode: "arg",
    args: (prompt) => [prompt],
    versionArgs: ["--version"],
    allowedTools: ["read_files", "shell"],
  },
  {
    key: "codebuddy",
    label: "CodeBuddy",
    binaries: ["codebuddy"],
    promptMode: "arg",
    args: (prompt) => ["-p", prompt],
    versionArgs: ["--version"],
    allowedTools: ["read_files", "shell"],
  },
];

export const LOCAL_AGENT_ADAPTERS_BY_KEY = new Map(
  LOCAL_AGENT_ADAPTERS.map((adapter) => [adapter.key, adapter]),
);

/**
 * Agent 应用识别目录：不区分 CLI 与 IDE/桌面应用，只要属于 Agent 类应用都通过同一条检测管线上报。
 * - 有适配器的条目（见 LOCAL_AGENT_ADAPTERS）在找到 CLI 时可被 Gateway 无头调用；
 * - 仅识别到桌面/IDE/扩展的条目同样会出现在绑定列表中（commandPath 记录安装位置，Gateway 内部不暴露给前端）。
 * 目录按数据驱动组织，新增应用只需在这里补一条记录。
 */
export type LocalAgentAppProbe = {
  key: string;
  label: string;
  /** 桌面应用 / IDE 名称（匹配开始菜单快捷方式、应用目录、macOS .app 包与 Linux .desktop）。 */
  appNames?: string[];
  /** VS Code 系 IDE 扩展 ID 前缀（例如 continue.continue、moonshot-ai.kimi-code）。 */
  extensionIds?: string[];
  /** 额外已知安装路径模板，支持 {{HOME}}/{{LOCALAPPDATA}}/{{APPDATA}}/{{PROGRAMFILES}}/{{PROGRAMFILESX86}}/{{PROGRAMDATA}} 与 ~/。 */
  installPaths?: string[];
};

export const LOCAL_AGENT_APP_PROBES: LocalAgentAppProbe[] = [
  { key: "cursor", label: "Cursor", appNames: ["Cursor"], installPaths: ["{{LOCALAPPDATA}}/Programs/cursor"] },
  { key: "codex", label: "Codex", appNames: ["Codex"], installPaths: ["{{LOCALAPPDATA}}/Programs/Codex"] },
  { key: "opencode", label: "OpenCode", appNames: ["OpenCode"] },
  { key: "goose", label: "Goose", appNames: ["Goose"] },
  { key: "kiro", label: "Kiro", appNames: ["Kiro"], installPaths: ["{{LOCALAPPDATA}}/Programs/Kiro"] },
  { key: "cline", label: "Cline", extensionIds: ["saoudrizwan.claude-dev", "cline.cline"] },
  { key: "copilot", label: "GitHub Copilot", appNames: ["GitHub Copilot"], extensionIds: ["github.copilot-chat"] },
  { key: "codebuddy", label: "CodeBuddy", appNames: ["CodeBuddy"], installPaths: ["{{LOCALAPPDATA}}/Programs/CodeBuddy"] },
  { key: "claude_desktop", label: "Claude", appNames: ["Claude"], installPaths: ["{{LOCALAPPDATA}}/AnthropicClaude"] },
  { key: "workbuddy", label: "WorkBuddy", appNames: ["WorkBuddy"] },
  { key: "windsurf", label: "Windsurf", appNames: ["Windsurf"], installPaths: ["{{LOCALAPPDATA}}/Programs/Windsurf"] },
  { key: "trae", label: "Trae", appNames: ["Trae", "Trae CN", "TRAE SOLO", "TRAE SOLO CN"] },
  { key: "qoder", label: "Qoder", appNames: ["Qoder"], installPaths: ["{{LOCALAPPDATA}}/Programs/Qoder"] },
  { key: "antigravity", label: "Antigravity", appNames: ["Antigravity", "Google Antigravity"], installPaths: ["{{LOCALAPPDATA}}/Programs/Antigravity"] },
  { key: "zed", label: "Zed", appNames: ["Zed"] },
  { key: "warp", label: "Warp", appNames: ["Warp"] },
  { key: "kimi", label: "Kimi", appNames: ["Kimi"], extensionIds: ["moonshot-ai.kimi-code"], installPaths: ["{{LOCALAPPDATA}}/Programs/kimi-desktop"] },
  { key: "continue", label: "Continue", appNames: ["Continue"], extensionIds: ["continue.continue"] },
  { key: "roo_code", label: "Roo Code", extensionIds: ["rooveterinaryinc.roo-cline", "roo-cline.roo-cline"] },
  { key: "kilo_code", label: "Kilo Code", extensionIds: ["kilocode.kilo-code"] },
  { key: "orca", label: "Orca", appNames: ["Orca"], installPaths: ["{{LOCALAPPDATA}}/Programs/orca"] },
];

export type DetectedAgent = {
  key: string;
  label: string;
  commandPath: string;
  version: string | null;
  /** cli：找到可执行 CLI，可被 Gateway 无头调用；app：仅识别到桌面/IDE 应用或扩展。 */
  source: "cli" | "app";
};

export type CliInvocation = {
  file: string;
  args: string[];
  stdin?: string;
  windowsVerbatimArguments?: boolean;
};

export function adapterTimeoutMs(adapter: LocalAgentAdapter): number {
  return adapter.timeoutMs ?? DEFAULT_TASK_TIMEOUT_MS;
}

function extraSearchDirs(): string[] {
  const home = os.homedir();
  const dirs: string[] = [
    path.join(home, ".local", "bin"),
    path.join(home, ".bun", "bin"),
    path.join(home, ".cargo", "bin"),
    path.join(home, "go", "bin"),
    path.join(home, ".volta", "bin"),
    path.join(home, ".asdf", "shims"),
    path.join(home, ".npm-global", "bin"),
    path.join(home, ".deno", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  if (process.platform === "win32") {
    if (process.env.APPDATA) dirs.push(path.join(process.env.APPDATA, "npm"));
    if (process.env.LOCALAPPDATA) {
      dirs.push(path.join(process.env.LOCALAPPDATA, "pnpm"));
      dirs.push(path.join(process.env.LOCALAPPDATA, "Microsoft", "WindowsApps"));
    }
    if (process.env.PNPM_HOME) dirs.push(process.env.PNPM_HOME);
  }
  return dirs;
}

function searchDirs(extraDirs: string[] = []): string[] {
  const raw = (process.env.PATH ?? "").split(path.delimiter);
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of [...raw, ...extraSearchDirs(), ...extraDirs]) {
    const trimmed = entry.trim().replace(/^"|"$/g, "");
    if (!trimmed) continue;
    const normalized = path.resolve(trimmed);
    const key = process.platform === "win32" ? normalized.toLowerCase() : normalized;
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      if (!statSync(normalized).isDirectory()) continue;
    } catch {
      continue;
    }
    result.push(normalized);
  }
  return result;
}

function executableNames(base: string): string[] {
  if (process.platform !== "win32") return [base];
  const pathext = (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .map((ext) => ext.trim().toLowerCase())
    .filter((ext) => ext && ext !== ".ps1" && ext !== ".vbs" && ext !== ".js");
  const ordered = [".exe", ".cmd", ".bat", ...pathext].filter(
    (ext, index, list) => list.indexOf(ext) === index,
  );
  return ordered.map((ext) => `${base}${ext}`);
}

function findExecutable(names: string[], dirs: string[]): string | null {
  for (const dir of dirs) {
    for (const name of names) {
      const full = path.join(dir, name);
      try {
        if (statSync(full).isFile()) return full;
      } catch {
        // 不存在则继续查找。
      }
    }
  }
  return null;
}

type ShimTarget = { file: string; prefixArgs: string[] };

/** 解析 npm/pnpm 生成的 .cmd 包装脚本，直接定位到真实可执行文件或 JS 入口（避免经过 cmd.exe 解析不可信提示词）。 */
function resolveWindowsShim(shimPath: string): ShimTarget | null {
  let content: string;
  try {
    content = readFileSync(shimPath, "utf8");
  } catch {
    return null;
  }
  const dir = path.dirname(shimPath);
  const rawMatches = content.match(/"[^"\r\n]+"|'[^'\r\n]+'/g) ?? [];
  const candidates: string[] = [];
  for (const rawToken of rawMatches) {
    const token = rawToken.slice(1, -1).trim();
    if (!token) continue;
    if (!/%dp0%/i.test(token) && !/%_prog%|node\.exe|cmd\.exe/i.test(token)) continue;
    const expanded = token.replace(/%dp0%\\?/gi, `${dir}${path.sep}`);
    if (/%[^%]+%/.test(expanded)) continue;
    let resolved = expanded;
    try {
      resolved = path.normalize(expanded);
    } catch {
      continue;
    }
    if (path.isAbsolute(resolved) && existsSync(resolved)) candidates.push(resolved);
  }
  for (const candidate of candidates) {
    const lower = candidate.toLowerCase();
    const base = path.basename(lower);
    if (base === "node.exe" || base === "cmd.exe") continue;
    if (lower.endsWith(".exe") || lower.endsWith(".com")) {
      return { file: candidate, prefixArgs: [] };
    }
  }
  for (const candidate of candidates) {
    const lower = candidate.toLowerCase();
    if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) {
      return { file: process.execPath, prefixArgs: [candidate] };
    }
  }
  return null;
}

function quoteCmdStatic(arg: string): string {
  return `"${arg.replace(/"/g, '""')}"`;
}

/**
 * 构造 CLI 调用方式：
 * - POSIX 直接 spawn；
 * - Windows 原生 .exe 直接 spawn；
 * - Windows .cmd/.bat 优先解析到真实 exe/js 直接 spawn；
 * - 仅当提示词通过 stdin 传递（命令行参数均为静态常量）时，才允许回退到 cmd.exe。
 *   提示词作为命令行参数且无法解析 .cmd 时直接报错，避免不可信消息经 cmd.exe 解释造成命令注入。
 */
export function buildInvocation(
  commandPath: string,
  adapter: LocalAgentAdapter,
  prompt: string,
): CliInvocation {
  const argv = adapter.promptMode === "arg" ? adapter.args(prompt) : adapter.args("");
  const stdin = adapter.promptMode === "stdin" ? prompt : undefined;
  if (process.platform !== "win32") {
    return { file: commandPath, args: argv, stdin };
  }
  const lower = commandPath.toLowerCase();
  if (!lower.endsWith(".cmd") && !lower.endsWith(".bat")) {
    return { file: commandPath, args: argv, stdin };
  }
  const shim = resolveWindowsShim(commandPath);
  if (shim) {
    return { file: shim.file, args: [...shim.prefixArgs, ...argv], stdin };
  }
  if (stdin === undefined) {
    throw Object.assign(
      new Error(`无法安全解析命令脚本 ${commandPath}：提示词需作为参数传递，请安装原生可执行 CLI 或在 gateway.config.json 中显式指定命令`),
      { code: "AGENT_UNSAFE_LAUNCH" },
    );
  }
  const comspec = process.env.ComSpec || "cmd.exe";
  const commandLine = `"${quoteCmdStatic(commandPath)} ${argv.map(quoteCmdStatic).join(" ")}"`;
  return {
    file: comspec,
    args: ["/d", "/s", "/c", commandLine],
    stdin,
    windowsVerbatimArguments: true,
  };
}

type RunResult = { code: number | null; stdout: string; stderr: string; timedOut: boolean; spawnError?: Error };

export function runCli(
  invocation: Omit<CliInvocation, "stdin">,
  options: {
    input?: string;
    timeoutMs: number;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    onChild?: (child: ChildProcess) => void;
  },
): Promise<RunResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const finish = (result: RunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(invocation.file, invocation.args, {
        cwd: options.cwd,
        env: options.env ?? process.env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      });
    } catch (error) {
      resolve({ code: null, stdout: "", stderr: "", timedOut: false, spawnError: error as Error });
      return;
    }
    options.onChild?.(child);
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, options.timeoutMs);
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
      if (stdout.length > 1024 * 1024) stdout = stdout.slice(-1024 * 1024);
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
      if (stderr.length > 64 * 1024) stderr = stderr.slice(-64 * 1024);
    });
    child.on("error", (error) => {
      finish({ code: null, stdout, stderr, timedOut, spawnError: error });
    });
    child.on("close", (code) => {
      finish({ code, stdout, stderr, timedOut });
    });
    if (options.input !== undefined) {
      child.stdin?.end(options.input);
    } else {
      child.stdin?.end();
    }
  });
}

const versionCache = new Map<string, { version: string | null; checkedAt: number }>();
const VERSION_CACHE_TTL_MS = 10 * 60 * 1000;

async function probeVersion(commandPath: string, adapter: LocalAgentAdapter): Promise<string | null> {
  const cached = versionCache.get(commandPath);
  if (cached && Date.now() - cached.checkedAt < VERSION_CACHE_TTL_MS) return cached.version;
  const versionArgs = adapter.versionArgs ?? ["--version"];
  const probeAdapter: LocalAgentAdapter = {
    ...adapter,
    promptMode: "arg",
    args: () => versionArgs,
  };
  let version: string | null = null;
  try {
    const invocation = buildInvocation(commandPath, probeAdapter, "");
    const result = await runCli(invocation, { timeoutMs: 5000 });
    if (!result.spawnError && !result.timedOut && result.code === 0) {
      const line = `${result.stdout}\n${result.stderr}`
        .split(/\r?\n/)
        .map((item) => item.trim())
        .find((item) => item.length > 0);
      version = line ? line.slice(0, 60) : null;
    }
  } catch {
    version = null;
  }
  versionCache.set(commandPath, { version, checkedAt: Date.now() });
  return version;
}

/** 扫描 PATH 与常见安装目录，返回本机已安装的 Agent CLI 与 Agent 应用（IDE/桌面应用/扩展）。 */
export async function detectLocalAgents(options: { extraDirs?: string[] } = {}): Promise<DetectedAgent[]> {
  const dirs = searchDirs(options.extraDirs);
  const probesByKey = new Map(LOCAL_AGENT_APP_PROBES.map((probe) => [probe.key, probe]));
  const catalog: Array<{ key: string; label: string; adapter?: LocalAgentAdapter }> = [];
  const seen = new Set<string>();
  for (const adapter of LOCAL_AGENT_ADAPTERS) {
    seen.add(adapter.key);
    catalog.push({ key: adapter.key, label: probesByKey.get(adapter.key)?.label ?? adapter.label, adapter });
  }
  for (const probe of LOCAL_AGENT_APP_PROBES) {
    if (seen.has(probe.key)) continue;
    seen.add(probe.key);
    catalog.push({ key: probe.key, label: probe.label });
  }
  const appMatches = detectInstalledAgentApps(LOCAL_AGENT_APP_PROBES);
  const cliMatches = new Map<string, string>();
  for (const adapter of LOCAL_AGENT_ADAPTERS) {
    for (const binary of adapter.binaries) {
      const commandPath = findExecutable(executableNames(binary), dirs);
      if (commandPath) {
        cliMatches.set(adapter.key, commandPath);
        break;
      }
    }
  }
  const results = await Promise.all(
    catalog.map(async (entry): Promise<DetectedAgent | null> => {
      const cliPath = entry.adapter ? cliMatches.get(entry.key) : undefined;
      if (entry.adapter && cliPath) {
        return {
          key: entry.key,
          label: entry.label,
          commandPath: cliPath,
          version: await probeVersion(cliPath, entry.adapter),
          source: "cli",
        };
      }
      const appPath = appMatches.get(entry.key);
      if (appPath) {
        return { key: entry.key, label: entry.label, commandPath: appPath, version: null, source: "app" };
      }
      return null;
    }),
  );
  return results.filter((item): item is DetectedAgent => item !== null);
}

function envTemplateValues(): Record<string, string | undefined> {
  return {
    HOME: os.homedir(),
    LOCALAPPDATA: process.env.LOCALAPPDATA,
    APPDATA: process.env.APPDATA,
    PROGRAMFILES: process.env.ProgramFiles ?? process.env.PROGRAMFILES,
    PROGRAMFILESX86: process.env["ProgramFiles(x86)"] ?? process.env["PROGRAMFILES(X86)"],
    PROGRAMDATA: process.env.ProgramData ?? process.env.PROGRAMDATA,
  };
}

function expandPathTemplate(template: string): string | null {
  let raw = template.trim();
  if (raw.startsWith("~/") || raw.startsWith("~\\")) raw = path.join(os.homedir(), raw.slice(2));
  const values = envTemplateValues();
  let missing = false;
  const expanded = raw.replace(/\{\{([A-Z0-9_]+)\}\}/g, (_match, name: string) => {
    const value = values[name];
    if (!value) {
      missing = true;
      return "";
    }
    return value;
  });
  return missing ? null : path.normalize(expanded);
}

/** 统一应用名用于匹配：忽略大小写、空白、快捷方式后缀与常见可执行后缀。 */
function normalizeAppName(value: string): string {
  return value
    .toLowerCase()
    .replace(/\s*[-–—]?\s*快捷方式$/u, "")
    .replace(/\.(exe|lnk|url|app|desktop)$/i, "")
    .replace(/[\s\u3000]+/g, "")
    .trim();
}

function matchProbeByName(name: string, probes: LocalAgentAppProbe[]): LocalAgentAppProbe | null {
  const normalized = normalizeAppName(name);
  if (!normalized) return null;
  let best: LocalAgentAppProbe | null = null;
  let bestLength = 0;
  for (const probe of probes) {
    for (const candidate of probe.appNames ?? []) {
      const target = normalizeAppName(candidate);
      if (!target) continue;
      if ((normalized === target || normalized.startsWith(target)) && target.length > bestLength) {
        best = probe;
        bestLength = target.length;
      }
    }
  }
  return best;
}

function scanDirectoryEntries(dir: string, probes: LocalAgentAppProbe[], found: Map<string, string>): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const stem = entry.name.replace(/\.(app|exe)$/i, "");
    const probe = matchProbeByName(stem, probes);
    if (probe && !found.has(probe.key)) found.set(probe.key, path.join(dir, entry.name));
  }
}

function scanShortcutDirectory(
  dir: string,
  probes: LocalAgentAppProbe[],
  found: Map<string, string>,
  depth: number,
): void {
  if (depth < 0) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      scanShortcutDirectory(full, probes, found, depth - 1);
      continue;
    }
    if (!/\.(lnk|url)$/i.test(entry.name)) continue;
    const probe = matchProbeByName(entry.name.replace(/\.(lnk|url)$/i, ""), probes);
    if (probe && !found.has(probe.key)) found.set(probe.key, full);
  }
}

function scanDesktopEntryDirectory(dir: string, probes: LocalAgentAppProbe[], found: Map<string, string>): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".desktop")) continue;
    const full = path.join(dir, entry.name);
    let probe = matchProbeByName(entry.name.replace(/\.desktop$/i, ""), probes);
    if (!probe) {
      try {
        const content = readFileSync(full, "utf8").slice(0, 4096);
        for (const match of content.matchAll(/^Name(?:\[[^\]]+\])?=(.+)$/gm)) {
          probe = matchProbeByName(match[1].trim(), probes);
          if (probe) break;
        }
      } catch {
        // 无法读取 .desktop 文件时仅按文件名匹配。
      }
    }
    if (probe && !found.has(probe.key)) found.set(probe.key, full);
  }
}

/** 扫描常见 IDE/编辑器的扩展目录，识别以扩展形式安装的 Agent 应用（如 Continue、Cline、Kimi Code）。 */
function scanExtensionDirectories(home: string, probes: LocalAgentAppProbe[], found: Map<string, string>): void {
  const withExtensions = probes.filter((probe) => (probe.extensionIds?.length ?? 0) > 0);
  if (withExtensions.length === 0) return;
  const ideDirs = [
    ".vscode",
    ".vscode-insiders",
    ".cursor",
    ".windsurf",
    ".trae",
    ".trae-cn",
    ".trae-aicc",
    ".qoder",
    ".kiro",
    ".antigravity",
    ".codebuddy",
  ];
  for (const ideDir of ideDirs) {
    const root = path.join(home, ideDir, "extensions");
    let entries;
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const folder = entry.name.toLowerCase();
      for (const probe of withExtensions) {
        if (found.has(probe.key)) continue;
        if ((probe.extensionIds ?? []).some((id) => folder.startsWith(`${id.toLowerCase()}-`))) {
          found.set(probe.key, path.join(root, entry.name));
        }
      }
    }
  }
}

/** 通过安装路径、开始菜单/桌面快捷方式、应用目录、IDE 扩展目录识别本机 Agent 应用。 */
export function detectInstalledAgentApps(
  probes: LocalAgentAppProbe[] = LOCAL_AGENT_APP_PROBES,
): Map<string, string> {
  const found = new Map<string, string>();
  for (const probe of probes) {
    for (const template of probe.installPaths ?? []) {
      const expanded = expandPathTemplate(template);
      if (!expanded) continue;
      if (existsSync(expanded)) {
        found.set(probe.key, expanded);
        break;
      }
    }
  }
  const home = os.homedir();
  if (process.platform === "win32") {
    const appDirs = [
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Programs") : null,
      process.env.ProgramFiles ?? process.env.PROGRAMFILES,
      process.env["ProgramFiles(x86)"] ?? process.env["PROGRAMFILES(X86)"],
    ].filter((dir): dir is string => Boolean(dir));
    for (const dir of appDirs) scanDirectoryEntries(dir, probes, found);
    const shortcutDirs = [
      process.env.APPDATA ? path.join(process.env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs") : null,
      process.env.ProgramData ? path.join(process.env.ProgramData, "Microsoft", "Windows", "Start Menu", "Programs") : null,
      path.join(home, "Desktop"),
      process.env.PUBLIC ? path.join(process.env.PUBLIC, "Desktop") : null,
    ].filter((dir): dir is string => Boolean(dir));
    for (const dir of shortcutDirs) scanShortcutDirectory(dir, probes, found, 3);
  } else if (process.platform === "darwin") {
    for (const dir of ["/Applications", path.join(home, "Applications")]) {
      scanDirectoryEntries(dir, probes, found);
    }
  } else {
    const applicationDirs = [
      "/usr/share/applications",
      "/usr/local/share/applications",
      path.join(home, ".local", "share", "applications"),
      "/var/lib/flatpak/exports/share/applications",
      path.join(home, ".local", "share", "flatpak", "exports", "share", "applications"),
    ];
    for (const dir of applicationDirs) scanDesktopEntryDirectory(dir, probes, found);
    for (const dir of ["/opt", path.join(home, "Applications")]) {
      scanDirectoryEntries(dir, probes, found);
    }
  }
  scanExtensionDirectories(home, probes, found);
  return found;
}
