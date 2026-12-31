import { createHash, createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, type TestApp } from "./helpers/test-app.js";

const ACCESS_KEY = "mock-access-key";
const SECRET_KEY = "mock-secret-key";
const BUCKET = "mesh-test-bucket";

function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

/** 模拟 S3 服务端的独立 SigV4 校验实现，验证客户端签名确实符合 AWS 规范。 */
function verifySigV4(req: IncomingMessage, url: URL, body: Buffer): { valid: boolean; reason?: string } {
  const auth = req.headers.authorization ?? "";
  const match =
    /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(
      auth,
    );
  if (!match) return { valid: false, reason: "malformed authorization header" };
  const [, accessKey, dateStamp, region, signedHeaders, signature] = match;
  if (accessKey !== ACCESS_KEY || region !== "us-east-1") return { valid: false, reason: "credential mismatch" };
  const headerNames = signedHeaders!.split(";");
  for (const required of ["host", "x-amz-content-sha256", "x-amz-date"]) {
    if (!headerNames.includes(required)) return { valid: false, reason: `missing signed header ${required}` };
  }
  const payloadHash = sha256Hex(body);
  if (req.headers["x-amz-content-sha256"] !== payloadHash) return { valid: false, reason: "payload hash mismatch" };
  const canonicalHeaders = headerNames
    .map((name) => `${name}:${String(req.headers[name] ?? "").trim()}\n`)
    .join("");
  const canonicalRequest = [req.method, url.pathname, "", canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", req.headers["x-amz-date"], scope, sha256Hex(canonicalRequest)].join("\n");
  const kDate = hmac(`AWS4${SECRET_KEY}`, dateStamp!);
  const kRegion = hmac(kDate, region!);
  const kService = hmac(kRegion, "s3");
  const kSigning = hmac(kService, "aws4_request");
  const expected = createHmac("sha256", kSigning).update(stringToSign).digest("hex");
  if (expected !== signature) return { valid: false, reason: "signature mismatch" };
  return { valid: true };
}

describe("对象存储驱动与就绪检查", () => {
  let s3Server: Server;
  let s3Endpoint = "";
  const objects = new Map<string, Buffer>();
  const requests: Array<{ method: string; path: string; signatureValid: boolean }> = [];
  const originalEnv: Record<string, string | undefined> = {};

  function setEnv(values: Record<string, string | undefined>) {
    for (const [key, value] of Object.entries(values)) {
      if (!(key in originalEnv)) originalEnv[key] = process.env[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  beforeAll(async () => {
    s3Server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const signature = verifySigV4(req, url, body);
        requests.push({ method: req.method ?? "", path: url.pathname, signatureValid: signature.valid });
        if (!signature.valid) {
          res.writeHead(403, { "Content-Type": "text/plain" });
          res.end(`AccessDenied: ${signature.reason}`);
          return;
        }
        const prefix = `/${BUCKET}/`;
        if (!url.pathname.startsWith(prefix)) {
          res.writeHead(404);
          res.end();
          return;
        }
        const key = decodeURIComponent(url.pathname.slice(prefix.length));
        if (req.method === "PUT") {
          objects.set(key, body);
          res.writeHead(200);
          res.end();
          return;
        }
        if (req.method === "GET") {
          const object = objects.get(key);
          if (!object) {
            res.writeHead(404);
            res.end();
            return;
          }
          res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": String(object.length) });
          res.end(object);
          return;
        }
        if (req.method === "DELETE") {
          const existed = objects.delete(key);
          res.writeHead(existed ? 204 : 404);
          res.end();
          return;
        }
        res.writeHead(405);
        res.end();
      });
    });
    await new Promise<void>((resolve) => s3Server.listen(0, "127.0.0.1", resolve));
    s3Endpoint = `http://127.0.0.1:${(s3Server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await new Promise<void>((resolve) => s3Server.close(() => resolve()));
  });

  it("就绪检查：本地存储与数据库正常时返回 200，S3 配置不完整时返回 503", async () => {
    const created = await createTestApp();
    const app: TestApp = created.app;
    try {
      const ready = await app.inject({ method: "GET", url: "/v1/health/ready" });
      expect(ready.statusCode).toBe(200);
      expect(ready.json()).toEqual({
        ok: true,
        checks: { database: true, storage: true, storageDriver: "local" },
      });

      setEnv({ MESH_STORAGE_DRIVER: "s3", MESH_S3_ENDPOINT: s3Endpoint, MESH_S3_BUCKET: "", MESH_S3_ACCESS_KEY_ID: ACCESS_KEY, MESH_S3_SECRET_ACCESS_KEY: SECRET_KEY });
      const broken = await app.inject({ method: "GET", url: "/v1/health/ready" });
      expect(broken.statusCode).toBe(503);
      expect(broken.json()).toMatchObject({ ok: false, checks: { database: true, storage: false, storageDriver: "s3" } });
      setEnv({ MESH_STORAGE_DRIVER: "local" });
    } finally {
      await created.cleanup();
    }
  });

  it("S3 驱动：SigV4 签名通过服务端校验，支持 PUT/GET/DELETE 且删除幂等", async () => {
    setEnv({
      MESH_STORAGE_DRIVER: "s3",
      MESH_S3_ENDPOINT: s3Endpoint,
      MESH_S3_BUCKET: BUCKET,
      MESH_S3_REGION: "us-east-1",
      MESH_S3_ACCESS_KEY_ID: ACCESS_KEY,
      MESH_S3_SECRET_ACCESS_KEY: SECRET_KEY,
      MESH_S3_FORCE_PATH_STYLE: "true",
    });
    const storage = await import("../src/services/storage.js");
    const payload = Buffer.from("mesh s3 storage object payload", "utf8");
    const key = await storage.saveObject(payload);
    expect(key).toMatch(/^[0-9a-f-]{36}\.bin$/);
    expect(objects.get(key)?.equals(payload)).toBe(true);

    const readBack = await storage.readObject(key);
    expect(readBack.equals(payload)).toBe(true);

    await storage.deleteObject(key);
    expect(objects.has(key)).toBe(false);
    // 删除不存在的对象按幂等成功处理
    await expect(storage.deleteObject(key)).resolves.toBeUndefined();
    await expect(storage.readObject(key)).rejects.toThrow(/S3 对象读取失败/);

    expect(requests.length).toBeGreaterThanOrEqual(5);
    expect(requests.every((item) => item.signatureValid)).toBe(true);
    expect(requests.map((item) => item.method)).toEqual(["PUT", "GET", "DELETE", "DELETE", "GET"]);
  });

  it("S3 配置不完整时明确失败，不回退到本地写入", async () => {
    setEnv({ MESH_STORAGE_DRIVER: "s3", MESH_S3_BUCKET: "" });
    const storage = await import("../src/services/storage.js");
    await expect(storage.saveObject(Buffer.from("x"))).rejects.toThrow(/S3 存储配置不完整/);
    const health = await storage.storageHealth();
    expect(health).toEqual({ driver: "s3", ok: false });
  });
});
