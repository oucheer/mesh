import { existsSync, readdirSync, readFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";

const apiDir = path.resolve(import.meta.dirname, "..");
const migrationsDir = path.join(apiDir, "prisma", "migrations");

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
  const envValues = loadEnvFile();
  const url = process.env.DATABASE_URL ?? envValues.DATABASE_URL ?? "file:./prisma/dev.db";
  if (!url.startsWith("file:")) {
    throw new Error("db:init 目前仅支持 SQLite file: 数据库地址");
  }
  const rawPath = url.slice("file:".length);
  return path.isAbsolute(rawPath) ? rawPath : path.resolve(apiDir, rawPath);
}

function tableColumns(db, table) {
  try {
    return db.prepare(`PRAGMA table_info("${table.replace(/"/g, '""')}")`).all().map((row) => row.name);
  } catch {
    return [];
  }
}

const databaseFile = resolveDatabaseFile();
mkdirSync(path.dirname(databaseFile), { recursive: true });
const db = new DatabaseSync(databaseFile);

const migrationDirs = readdirSync(migrationsDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();

for (const dir of migrationDirs) {
  let sql = readFileSync(path.join(migrationsDir, dir, "migration.sql"), "utf8");
  // SQLite 不支持 ALTER TABLE ... ADD COLUMN IF NOT EXISTS：重复执行时跳过已存在列的 ALTER 语句。
  sql = sql.replace(
    /ALTER TABLE "([^"]+)" ADD COLUMN "([^"]+)" [^;]+;/g,
    (statement, table, column) => (tableColumns(db, table).includes(column) ? "" : statement),
  );
  if (sql.trim()) db.exec(sql);
}

db.close();
console.log(`数据库已初始化：${databaseFile}`);
