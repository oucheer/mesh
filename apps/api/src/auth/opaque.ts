import { createHash, randomBytes } from "node:crypto";

/** 设备凭证只保存 SHA-256 摘要；原文仅在配对完成响应中出现一次。 */
export function hashOpaqueToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function generateDeviceToken(): { token: string; tokenHash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, tokenHash: hashOpaqueToken(token) };
}

export function generatePairingCode(): { code: string; codeHash: string } {
  const code = randomBytes(6).toString("hex");
  return { code, codeHash: hashOpaqueToken(code) };
}
