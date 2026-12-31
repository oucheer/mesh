import { connect } from "node:net";
import { ERROR_CODES } from "@mesh/contracts";
import { AppError } from "../errors.js";

export type ScanConfig = {
  enabled: boolean;
  host: string;
  port: number;
  timeoutMs: number;
  failClosed: boolean;
};

/** 读取 ClamAV clamd（INSTREAM 协议）配置；未设置 MESH_CLAMD_HOST 时关闭扫描。 */
export function getScanConfig(): ScanConfig {
  const host = (process.env.MESH_CLAMD_HOST ?? "").trim();
  const rawPort = Number.parseInt(process.env.MESH_CLAMD_PORT ?? "3310", 10);
  const rawTimeout = Number.parseInt(process.env.MESH_SCAN_TIMEOUT_MS ?? "10000", 10);
  return {
    enabled: host.length > 0,
    host,
    port: Number.isInteger(rawPort) && rawPort > 0 && rawPort <= 65535 ? rawPort : 3310,
    timeoutMs: Number.isInteger(rawTimeout) && rawTimeout >= 100 && rawTimeout <= 120_000 ? rawTimeout : 10000,
    // 默认 fail-closed：扫描服务不可用或超时时拒绝上传。
    failClosed: process.env.MESH_SCAN_FAIL_OPEN !== "true",
  };
}

export class ScanUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScanUnavailableError";
  }
}

function isCleanResponse(text: string): { clean: boolean; signature?: string } {
  if (/stream:[ \t]*OK/i.test(text)) return { clean: true };
  const found = text.match(/stream:[ \t]*(.+?)[ \t]+FOUND/i);
  if (found) return { clean: false, signature: found[1] };
  if (/INSTREAM size limit exceeded/i.test(text)) {
    throw new ScanUnavailableError("scan size limit exceeded");
  }
  throw new ScanUnavailableError(`unexpected scanner response: ${text.slice(0, 80)}`);
}

/** 通过 clamd INSTREAM 协议扫描二进制内容。 */
export async function scanBuffer(
  buffer: Buffer,
  config: ScanConfig = getScanConfig(),
): Promise<{ clean: boolean; signature?: string }> {
  if (!config.enabled) return { clean: true };
  return new Promise((resolve, reject) => {
    let settled = false;
    let response = "";
    const socket = connect({ host: config.host, port: config.port });
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      fn();
    };
    socket.setTimeout(config.timeoutMs, () => {
      finish(() => reject(new ScanUnavailableError("scanner timeout")));
    });
    socket.on("error", (error) => {
      finish(() => reject(new ScanUnavailableError(error.message)));
    });
    socket.on("data", (chunk) => {
      response += chunk.toString("utf8");
      if (response.includes("\0") || response.length > 4096) {
        finish(() => {
          try {
            resolve(isCleanResponse(response));
          } catch (error) {
            reject(error);
          }
        });
      }
    });
    socket.on("close", () => {
      if (!settled) {
        finish(() => {
          try {
            resolve(isCleanResponse(response));
          } catch (error) {
            reject(error);
          }
        });
      }
    });
    socket.on("connect", () => {
      socket.write("zINSTREAM\0");
      const chunkSize = 64 * 1024;
      for (let offset = 0; offset < buffer.length; offset += chunkSize) {
        const chunk = buffer.subarray(offset, Math.min(offset + chunkSize, buffer.length));
        const header = Buffer.alloc(4);
        header.writeUInt32BE(chunk.length, 0);
        socket.write(header);
        socket.write(chunk);
      }
      socket.write(Buffer.alloc(4));
    });
  });
}

/** 上传前内容安全校验；命中恶意特征返回 422 CONTENT_BLOCKED，扫描不可用时按配置 fail-closed。 */
export async function assertContentClean(buffer: Buffer): Promise<void> {
  const config = getScanConfig();
  if (!config.enabled) return;
  let result: { clean: boolean; signature?: string };
  try {
    result = await scanBuffer(buffer, config);
  } catch {
    if (config.failClosed) {
      throw new AppError(503, ERROR_CODES.SCAN_UNAVAILABLE, "内容安全扫描服务不可用，请稍后重试");
    }
    return;
  }
  if (!result.clean) {
    throw new AppError(422, ERROR_CODES.CONTENT_BLOCKED, "文件未通过内容安全扫描，已拒绝上传");
  }
}
