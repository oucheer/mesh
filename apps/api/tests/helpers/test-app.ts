import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import type { PrismaClient } from "@prisma/client";

const apiDir = path.resolve(import.meta.dirname, "..", "..");
const migrationFile = path.join(apiDir, "prisma", "migrations", "000_init", "migration.sql");
const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");

export type TestApp = FastifyInstance;

export async function createTestApp(): Promise<{
  app: TestApp;
  db: PrismaClient;
  cleanup: () => Promise<void>;
}> {
  const workDir = await mkdtemp(path.join(tmpdir(), "mesh-api-test-"));
  const dbFile = path.join(workDir, "test.db");
  const databaseUrl = `file:${dbFile.split(path.sep).join("/")}`;
  const migrationSql = await readFile(migrationFile, "utf8");
  const database = new DatabaseSync(dbFile);
  database.exec(migrationSql);
  database.close();

  process.env.DATABASE_URL = databaseUrl;
  const { buildApp } = await import("../../src/app.js");
  const app = await buildApp();
  const { db } = await import("../../src/db.js");

  return {
    app,
    db,
    cleanup: async () => {
      await app.close();
      await rm(workDir, { recursive: true, force: true });
    },
  };
}
