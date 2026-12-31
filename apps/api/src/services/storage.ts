import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { env } from "../env.js";

/**
 * 私有对象存储抽象：
 * - local（默认）：写入 MESH_STORAGE_DIR 本地私有目录；
 * - s3：兼容 S3/OSS/MinIO/R2 的对象存储，使用 path-style 或 virtual-hosted 地址与 AWS SigV4 签名，
 *   通过 MESH_STORAGE_DRIVER=s3 及 MESH_S3_* 环境变量启用。
 * 接口保持 saveObject / readObject / deleteObject 不变，调用方无需感知驱动差异。
 * 注意：分片上传的临时分片目录（uploadTempDir）始终位于本地磁盘，合并完成后再整体写入对象存储。
 */

export type StorageDriverName = "local" | "s3";

export interface S3Config {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  forcePathStyle: boolean;
}

export function storageDriverName(): StorageDriverName {
  return (process.env.MESH_STORAGE_DRIVER ?? "local").trim().toLowerCase() === "s3" ? "s3" : "local";
}

export function resolveS3Config(): S3Config {
  const endpoint = (process.env.MESH_S3_ENDPOINT ?? "").trim().replace(/\/+$/, "");
  const bucket = (process.env.MESH_S3_BUCKET ?? "").trim();
  const accessKeyId = (process.env.MESH_S3_ACCESS_KEY_ID ?? "").trim();
  const secretAccessKey = (process.env.MESH_S3_SECRET_ACCESS_KEY ?? "").trim();
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
    throw new Error(
      "S3 存储配置不完整：需要 MESH_S3_ENDPOINT、MESH_S3_BUCKET、MESH_S3_ACCESS_KEY_ID、MESH_S3_SECRET_ACCESS_KEY",
    );
  }
  const parsed = new URL(endpoint);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("MESH_S3_ENDPOINT 必须是 http(s) 地址");
  }
  return {
    endpoint,
    region: (process.env.MESH_S3_REGION ?? "us-east-1").trim() || "us-east-1",
    bucket,
    accessKeyId,
    secretAccessKey,
    sessionToken: (process.env.MESH_S3_SESSION_TOKEN ?? "").trim() || undefined,
    forcePathStyle: (process.env.MESH_S3_FORCE_PATH_STYLE ?? "true").trim().toLowerCase() !== "false",
  };
}

function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

function encodeObjectKey(key: string): string {
  return key.split("/").map((segment) => encodeURIComponent(segment)).join("/");
}

function s3ObjectUrl(config: S3Config, key: string): URL {
  const base = new URL(config.endpoint);
  const basePath = base.pathname.replace(/\/+$/, "");
  if (config.forcePathStyle) {
    return new URL(`${base.protocol}//${base.host}${basePath}/${encodeURIComponent(config.bucket)}/${encodeObjectKey(key)}`);
  }
  return new URL(`${base.protocol}//${config.bucket}.${base.host}${basePath}/${encodeObjectKey(key)}`);
}

/**
 * 生成 AWS Signature Version 4 请求头（S3 服务）。
 * 仅用于无查询参数的 PUT/GET/DELETE 对象请求，因此 canonical query string 为空。
 */
export function buildS3SignedHeaders(input: {
  method: string;
  url: URL;
  payloadHash: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  now?: Date;
}): Record<string, string> {
  const now = input.now ?? new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const headers: Record<string, string> = {
    host: input.url.host,
    "x-amz-content-sha256": input.payloadHash,
    "x-amz-date": amzDate,
  };
  if (input.sessionToken) headers["x-amz-security-token"] = input.sessionToken;
  const sortedNames = Object.keys(headers).sort();
  const canonicalHeaders = sortedNames.map((name) => `${name}:${headers[name]!.trim()}\n`).join("");
  const signedHeaders = sortedNames.join(";");
  const canonicalRequest = [
    input.method.toUpperCase(),
    input.url.pathname || "/",
    "",
    canonicalHeaders,
    signedHeaders,
    input.payloadHash,
  ].join("\n");
  const scope = `${dateStamp}/${input.region}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    sha256Hex(canonicalRequest),
  ].join("\n");
  const kDate = hmacSha256(`AWS4${input.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, input.region);
  const kService = hmacSha256(kRegion, "s3");
  const kSigning = hmacSha256(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign).digest("hex");
  return {
    ...headers,
    authorization: `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

async function s3Request(
  config: S3Config,
  method: "PUT" | "GET" | "DELETE",
  key: string,
  body?: Buffer,
): Promise<Response> {
  const url = s3ObjectUrl(config, key);
  const payload = body ?? Buffer.alloc(0);
  const signed = buildS3SignedHeaders({
    method,
    url,
    payloadHash: sha256Hex(payload),
    region: config.region,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    sessionToken: config.sessionToken,
  });
  const headers: Record<string, string> = { ...signed };
  // fetch 会根据 URL 自动设置 Host；删除手写 host 避免被运行时拒绝。
  delete headers.host;
  if (body) headers["content-length"] = String(body.length);
  return fetch(url, {
    method,
    headers,
    body: body ? new Uint8Array(body) : undefined,
  });
}

/** 安全键名：仅允许单层文件名，防止路径穿越。 */
function baseKey(key: string): string {
  const safe = path.basename(key);
  if (!safe || safe === "." || safe === "..") {
    throw new Error("非法的存储对象键");
  }
  return safe;
}

export async function saveObject(buffer: Buffer): Promise<string> {
  const key = `${randomUUID()}.bin`;
  if (storageDriverName() === "s3") {
    const config = resolveS3Config();
    const response = await s3Request(config, "PUT", key, buffer);
    if (!response.ok) {
      throw new Error(`S3 对象上传失败：HTTP ${response.status}`);
    }
    return key;
  }
  await mkdir(env.storageDir, { recursive: true });
  await writeFile(path.join(env.storageDir, key), buffer);
  return key;
}

export async function readObject(key: string): Promise<Buffer> {
  const safeKey = baseKey(key);
  if (storageDriverName() === "s3") {
    const config = resolveS3Config();
    const response = await s3Request(config, "GET", safeKey);
    if (!response.ok) {
      throw new Error(`S3 对象读取失败：HTTP ${response.status}`);
    }
    return Buffer.from(await response.arrayBuffer());
  }
  return readFile(path.join(env.storageDir, safeKey));
}

export async function deleteObject(key: string): Promise<void> {
  const safeKey = baseKey(key);
  if (storageDriverName() === "s3") {
    const config = resolveS3Config();
    const response = await s3Request(config, "DELETE", safeKey);
    // S3 删除不存在的对象返回 404，按幂等删除处理。
    if (!response.ok && response.status !== 404) {
      throw new Error(`S3 对象删除失败：HTTP ${response.status}`);
    }
    return;
  }
  await rm(path.join(env.storageDir, safeKey), { force: true });
}

/** 就绪检查：local 校验目录可写；s3 校验配置完整（不发起额外的对象请求）。 */
export async function storageHealth(): Promise<{ driver: StorageDriverName; ok: boolean }> {
  const driver = storageDriverName();
  if (driver === "s3") {
    try {
      resolveS3Config();
      return { driver, ok: true };
    } catch {
      return { driver, ok: false };
    }
  }
  try {
    await mkdir(env.storageDir, { recursive: true });
    return { driver, ok: true };
  } catch {
    return { driver, ok: false };
  }
}

export function uploadTempDir(uploadId: string): string {
  return path.join(env.storageDir, "uploads", path.basename(uploadId));
}

export async function removeUploadTempDir(uploadId: string): Promise<void> {
  await rm(uploadTempDir(uploadId), { recursive: true, force: true });
}
