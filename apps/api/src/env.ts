import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { AppError } from "./errors.js";

const apiRoot = path.resolve(import.meta.dirname, "..");

/** 读取 apps/api/.env（若存在）：只填充尚未设置的变量，便于按 README 配置本地开发。 */
function loadLocalEnvFile(): void {
  const envPath = path.join(apiRoot, ".env");
  if (!existsSync(envPath)) return;
  for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match || process.env[match[1]] !== undefined) continue;
    process.env[match[1]] = match[2].replace(/^["']|["']$/g, "");
  }
}

loadLocalEnvFile();

/**
 * PrismaClient 会把相对 `file:` 路径解析为相对 schema.prisma 所在目录（apps/api/prisma），
 * 而 `db:init` 与开发约定以 apps/api 为基准；统一转换为绝对路径，避免默认配置打不开数据库。
 */
function resolveDatabaseUrl(raw: string): string {
  if (!raw.startsWith("file:")) return raw;
  const filePath = raw.slice("file:".length);
  if (!filePath || filePath === ":memory:" || path.isAbsolute(filePath)) return raw;
  return `file:${path.resolve(apiRoot, filePath).replace(/\\/g, "/")}`;
}

const appEnv = process.env.APP_ENV ?? "development";

const jwtSecret =
  process.env.JWT_SECRET ??
  (appEnv === "development" ? "dev-only-secret-do-not-use-in-production" : undefined);

if (!jwtSecret) {
  throw new Error("JWT_SECRET must be set outside development.");
}

if (appEnv !== "development" && appEnv !== "production") {
  throw new Error(`Unsupported APP_ENV: ${appEnv}`);
}

export const env = {
  appEnv,
  isProduction: appEnv === "production",
  isDevelopment: appEnv === "development",
  port: Number(process.env.PORT ?? 8787),
  databaseUrl: resolveDatabaseUrl(process.env.DATABASE_URL ?? "file:./prisma/dev.db"),
  jwtSecret,
  webOrigin: process.env.WEB_ORIGIN ?? "http://localhost:5173",
  storageDir: process.env.MESH_STORAGE_DIR ?? path.resolve("storage"),
  /** 对外可达的 API 基础地址；用于拼接 OAuth 回调地址（未设置时按请求 Host 推导）。 */
  apiPublicUrl: process.env.MESH_API_PUBLIC_URL ?? "",
} as const;

export function assertDevOnly() {
  if (!env.isDevelopment) {
    throw new AppError(404, "VALIDATION_ERROR", "Not found");
  }
}
