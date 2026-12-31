import path from "node:path";
import type { AttachmentDTO } from "@mesh/contracts";
import { AppError } from "../errors.js";
import { ERROR_CODES } from "@mesh/contracts";

export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const MAX_CHUNKED_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const CHUNK_SIZE = 1024 * 1024;
export const MAX_ATTACHMENTS_PER_MESSAGE = 5;
export const MAX_TASK_ARTIFACTS = 10;
export const UPLOAD_SESSION_TTL_MS = 60 * 60 * 1000;

export const ALLOWED_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "application/pdf",
  "text/plain",
]);

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

export function toAttachmentDTO(row: {
  id: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: Date;
}): AttachmentDTO {
  return {
    id: row.id,
    fileName: row.fileName,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    createdAt: row.createdAt.toISOString(),
  };
}

export function sanitizeFileName(input: string | undefined): string {
  const base = path.basename((input ?? "").trim().replace(/\\/g, "/"));
  const cleaned = base.replace(/[\u0000-\u001f<>:"|?*]/g, "_").slice(0, 120);
  if (!cleaned || cleaned === "." || cleaned === "..") {
    throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "附件文件名无效");
  }
  return cleaned;
}

export function assertAllowedMimeType(input: string | undefined): string {
  const mimeType = (input ?? "").trim().toLowerCase();
  if (!ALLOWED_MIME_TYPES.has(mimeType)) {
    throw new AppError(
      400,
      ERROR_CODES.VALIDATION_ERROR,
      "不支持的附件类型，仅允许 PNG/JPEG/GIF/WebP/PDF/TXT",
    );
  }
  return mimeType;
}

/** 严格校验 Base64 并解码，限制解码后字节数。 */
export function decodeBase64Strict(dataBase64: string | undefined, maxBytes: number): Buffer {
  const value = dataBase64 ?? "";
  if (!value || value.length > Math.ceil((maxBytes * 4) / 3) + 8) {
    throw new AppError(
      413,
      ERROR_CODES.VALIDATION_ERROR,
      `附件大小必须在 1 字节到 ${Math.round(maxBytes / (1024 * 1024))}MB 之间`,
    );
  }
  if (!BASE64_PATTERN.test(value)) {
    throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "附件内容不是有效的 Base64 数据");
  }
  const data = Buffer.from(value, "base64");
  if (data.length === 0 || data.length > maxBytes) {
    throw new AppError(
      413,
      ERROR_CODES.VALIDATION_ERROR,
      `附件不能超过 ${Math.round(maxBytes / (1024 * 1024))}MB`,
    );
  }
  return data;
}
