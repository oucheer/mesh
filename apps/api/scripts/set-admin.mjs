import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";

const apiDir = path.resolve(import.meta.dirname, "..");

function loadEnvFile() {
  const envPath = path.join(apiDir, ".env");
  if (!existsSync(envPath)) return {};
  const values = {};
  for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!match) continue;
    values[match[1]] = match[2].replace(/^["']|["']$/g, "");
  }
  return values;
}

function resolveDatabaseFile() {
  const url = process.env.DATABASE_URL ?? loadEnvFile().DATABASE_URL ?? "file:./prisma/dev.db";
  if (!url.startsWith("file:")) throw new Error("仅支持 SQLite file: 数据库地址");
  const raw = url.slice("file:".length);
  return path.isAbsolute(raw) ? raw : path.resolve(apiDir, raw);
}

const args = process.argv.slice(2);
const revoke = args.includes("--revoke");
const handle = args.find((arg) => !arg.startsWith("--"))?.trim().toLowerCase();
if (!handle) {
  console.error("用法：pnpm --filter @mesh/api admin:set -- <handle> [--revoke]");
  process.exit(1);
}

const db = new DatabaseSync(resolveDatabaseFile());
const result = db
  .prepare("UPDATE users SET role = ?, updated_at = ? WHERE handle = ? AND deleted_at IS NULL")
  .run(revoke ? "user" : "admin", new Date().toISOString(), handle);
db.close();
if (Number(result.changes) === 0) {
  console.error(`未找到有效用户：${handle}`);
  process.exit(1);
}
console.log(revoke ? `已撤销管理员角色：${handle}` : `已授予管理员角色：${handle}`);
