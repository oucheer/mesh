import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import type { FastifyInstance } from "fastify";
import type { PrismaClient } from "@prisma/client";
import { createTestApp } from "./helpers/test-app.js";
import { authorization, registerUser, type TestUser } from "./helpers/users.js";

const INFECTED = "X5O!EICAR-TEST-SIGNATURE-PROOF";
const CLEAN = "hello mesh attachment";

let app: FastifyInstance;
let db: PrismaClient;
let cleanup: () => Promise<void>;
let clamd: Server;
let clamdPort: number;
const scanned: Buffer[] = [];
let streamCount = 0;

function startMockClamd(): Promise<{ server: Server; port: number }> {
  const server = createServer((socket: Socket) => {
    let acc = Buffer.alloc(0);
    let parsedCommand = false;
    let offset = 0;
    const parts: Buffer[] = [];
    const reset = () => {
      acc = Buffer.alloc(0);
      parsedCommand = false;
      offset = 0;
      parts.length = 0;
    };
    socket.on("data", (chunk) => {
      acc = Buffer.concat([acc, chunk]);
      if (!parsedCommand) {
        const nul = acc.indexOf(0);
        if (nul < 0) return;
        const command = acc.subarray(0, nul).toString("utf8");
        if (!command.startsWith("zINSTREAM")) {
          socket.end("UNKNOWN COMMAND\0");
          return;
        }
        parsedCommand = true;
        offset = nul + 1;
        streamCount += 1;
      }
      for (;;) {
        if (acc.length < offset + 4) return;
        const size = acc.readUInt32BE(offset);
        offset += 4;
        if (size === 0) {
          const content = Buffer.concat(parts);
          scanned.push(content);
          const text = content.toString("utf8");
          const response = text.includes("EICAR-TEST-SIGNATURE")
            ? "stream: Eicar-Test-Signature FOUND\0"
            : "stream: OK\0";
          socket.end(response);
          reset();
          return;
        }
        if (acc.length < offset + size) return;
        parts.push(acc.subarray(offset, offset + size));
        offset += size;
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      resolve({ server, port: address.port });
    });
  });
}

async function closedPort(): Promise<number> {
  const temp = createServer();
  await new Promise<void>((resolve) => temp.listen(0, "127.0.0.1", resolve));
  const port = (temp.address() as AddressInfo).port;
  await new Promise<void>((resolve) => temp.close(() => resolve()));
  return port;
}

async function upload(viewer: TestUser, content: string, fileName = "note.txt") {
  return app.inject({
    method: "POST",
    url: "/v1/attachments",
    headers: authorization(viewer),
    payload: {
      fileName,
      mimeType: "text/plain",
      dataBase64: Buffer.from(content).toString("base64"),
    },
  });
}

beforeAll(async () => {
  const created = await createTestApp();
  app = created.app;
  db = created.db;
  cleanup = created.cleanup;
  const started = await startMockClamd();
  clamd = started.server;
  clamdPort = started.port;
  process.env.MESH_CLAMD_HOST = "127.0.0.1";
  process.env.MESH_CLAMD_PORT = String(clamdPort);
});

afterAll(async () => {
  delete process.env.MESH_CLAMD_HOST;
  delete process.env.MESH_CLAMD_PORT;
  delete process.env.MESH_SCAN_FAIL_OPEN;
  await new Promise<void>((resolve) => clamd.close(() => resolve()));
  await cleanup();
});

describe("附件内容安全扫描（ClamAV clamd INSTREAM）", () => {
  it("TC-036：干净附件按 INSTREAM 协议扫描后允许上传", async () => {
    const user = await registerUser(app, "scan_clean");
    const before = scanned.length;
    const response = await upload(user, CLEAN);
    expect(response.statusCode).toBe(201);
    expect(scanned.length).toBe(before + 1);
    expect(scanned[before].toString("utf8")).toBe(CLEAN);
    expect(streamCount).toBeGreaterThanOrEqual(1);
  });

  it("TC-037：命中恶意特征的单附件与分片上传被拒绝并记录审计", async () => {
    const user = await registerUser(app, "scan_bad");
    const response = await upload(user, INFECTED, "bad.txt");
    expect(response.statusCode).toBe(422);
    expect((response.json() as { error_code: string }).error_code).toBe("CONTENT_BLOCKED");
    expect(await db.attachment.count({ where: { uploaderUserId: user.id } })).toBe(0);
    const denied = await db.auditEvent.findFirst({
      where: { actorUserId: user.id, action: "attachment.scan", decision: "deny" },
    });
    expect(denied).toBeTruthy();
    expect(denied?.detail).toContain("CONTENT_BLOCKED");

    const bytes = Buffer.from(INFECTED);
    const session = await app.inject({
      method: "POST",
      url: "/v1/attachments/uploads",
      headers: authorization(user),
      payload: { fileName: "bad-chunked.txt", mimeType: "text/plain", sizeBytes: bytes.length },
    });
    expect(session.statusCode).toBe(201);
    const uploadId = (session.json() as { uploadId: string }).uploadId;
    const chunk = await app.inject({
      method: "PUT",
      url: `/v1/attachments/uploads/${uploadId}/chunks/0`,
      headers: authorization(user),
      payload: { dataBase64: bytes.toString("base64") },
    });
    expect(chunk.statusCode).toBe(200);
    const complete = await app.inject({
      method: "POST",
      url: `/v1/attachments/uploads/${uploadId}/complete`,
      headers: authorization(user),
    });
    expect(complete.statusCode).toBe(422);
    expect((complete.json() as { error_code: string }).error_code).toBe("CONTENT_BLOCKED");
    expect(await db.attachment.count({ where: { uploaderUserId: user.id } })).toBe(0);
    expect(await db.auditEvent.count({
      where: { actorUserId: user.id, action: "attachment.scan", decision: "deny" },
    })).toBe(2);
  });

  it("TC-038：扫描服务不可用时默认 fail-closed；显式允许 fail-open 时放行", async () => {
    const user = await registerUser(app, "scan_down");
    process.env.MESH_CLAMD_PORT = String(await closedPort());
    const blocked = await upload(user, CLEAN);
    expect(blocked.statusCode).toBe(503);
    expect((blocked.json() as { error_code: string }).error_code).toBe("SCAN_UNAVAILABLE");
    expect(await db.attachment.count({ where: { uploaderUserId: user.id } })).toBe(0);
    const unavailableAudit = await db.auditEvent.findFirst({
      where: { actorUserId: user.id, action: "attachment.scan", decision: "deny" },
    });
    expect(unavailableAudit?.detail).toContain("SCAN_UNAVAILABLE");

    process.env.MESH_SCAN_FAIL_OPEN = "true";
    const allowed = await upload(user, CLEAN);
    expect(allowed.statusCode).toBe(201);
    expect(await db.attachment.count({ where: { uploaderUserId: user.id } })).toBe(1);
    delete process.env.MESH_SCAN_FAIL_OPEN;
    process.env.MESH_CLAMD_PORT = String(clamdPort);
  });
});
