import type { AttachmentDTO } from "@mesh/contracts";

const TOKEN_KEY = "mesh.session";

export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const ALLOWED_ATTACHMENT_TYPES = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "application/pdf",
  "text/plain",
];

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly errorCode: string,
    message: string,
) {
    super(message);
  }
}

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

export function setToken(token: string): void {
  localStorage.setItem(TOKEN_KEY, token);
}

export function clearToken(): void {
  localStorage.removeItem(TOKEN_KEY);
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = getToken();
  const headers = new Headers(init.headers);
  headers.set("Accept", "application/json");
  if (init.body) headers.set("Content-Type", "application/json");
  if (token) headers.set("Authorization", `Bearer ${token}`);
  const response = await fetch(`/v1${path}`, { ...init, headers });
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    throw new ApiError(
      response.status,
      payload?.error_code ?? "INTERNAL_ERROR",
      payload?.message ?? "请求失败，请稍后重试",
    );
  }
  return payload as T;
}

export function get<T>(path: string): Promise<T> {
  return api<T>(path);
}

export function post<T>(path: string, body?: unknown): Promise<T> {
  return api<T>(path, {
    method: "POST",
    body: body === undefined ? JSON.stringify({}) : JSON.stringify(body),
  });
}

export function put<T>(path: string, body?: unknown): Promise<T> {
  return api<T>(path, {
    method: "PUT",
    body: body === undefined ? JSON.stringify({}) : JSON.stringify(body),
  });
}

export async function apiBlob(path: string): Promise<Response> {
  const token = getToken();
  const headers = new Headers();
  if (token) headers.set("Authorization", `Bearer ${token}`);
  const response = await fetch(`/v1${path}`, { headers });
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    throw new ApiError(
      response.status,
      payload?.error_code ?? "INTERNAL_ERROR",
      payload?.message ?? "请求失败，请稍后重试",
    );
  }
  return response;
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("读取文件失败"));
    reader.onload = () => {
      const result = String(reader.result ?? "");
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.readAsDataURL(file);
  });
}

export async function uploadAttachment(file: File): Promise<AttachmentDTO> {
  if (file.size === 0) throw new ApiError(400, "VALIDATION_ERROR", "文件不能为空");
  if (file.size > MAX_ATTACHMENT_BYTES) throw new ApiError(413, "VALIDATION_ERROR", "附件不能超过 5MB");
  if (!ALLOWED_ATTACHMENT_TYPES.includes(file.type)) {
    throw new ApiError(400, "VALIDATION_ERROR", "仅支持 PNG/JPEG/GIF/WebP/PDF/TXT 附件");
  }
  const dataBase64 = await readFileAsBase64(file);
  return post<AttachmentDTO>("/attachments", {
    fileName: file.name,
    mimeType: file.type,
    dataBase64,
  });
}

export const MAX_CHUNKED_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const CHUNK_UPLOAD_SIZE = 1024 * 1024;

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const step = 0x8000;
  for (let index = 0; index < bytes.length; index += step) {
    binary += String.fromCharCode(...bytes.subarray(index, index + step));
  }
  return btoa(binary);
}

/** 大于 5MB 的文件自动使用分片上传（1MB 分片，最大 20MB），避免单次请求体过大。 */
export async function uploadAttachmentAuto(
  file: File,
  onProgress?: (percent: number) => void,
): Promise<AttachmentDTO> {
  if (file.size === 0) throw new ApiError(400, "VALIDATION_ERROR", "文件不能为空");
  if (file.size > MAX_CHUNKED_ATTACHMENT_BYTES) {
    throw new ApiError(413, "VALIDATION_ERROR", "附件不能超过 20MB");
  }
  if (!ALLOWED_ATTACHMENT_TYPES.includes(file.type)) {
    throw new ApiError(400, "VALIDATION_ERROR", "仅支持 PNG/JPEG/GIF/WebP/PDF/TXT 附件");
  }
  if (file.size <= MAX_ATTACHMENT_BYTES) {
    onProgress?.(100);
    return uploadAttachment(file);
  }
  const session = await post<{
    uploadId: string;
    chunkSize: number;
    chunkCount: number;
    expiresAt: string;
  }>("/attachments/uploads", {
    fileName: file.name,
    mimeType: file.type,
    sizeBytes: file.size,
  });
  for (let index = 0; index < session.chunkCount; index += 1) {
    const start = index * session.chunkSize;
    const end = Math.min(file.size, start + session.chunkSize);
    const chunk = await file.slice(start, end).arrayBuffer();
    await api<{ received: number }>(
      `/attachments/uploads/${session.uploadId}/chunks/${index}`,
      {
        method: "PUT",
        body: JSON.stringify({ dataBase64: arrayBufferToBase64(chunk) }),
      },
    );
    onProgress?.(Math.round(((index + 1) / (session.chunkCount + 1)) * 100));
  }
  const attachment = await post<AttachmentDTO>(
    `/attachments/uploads/${session.uploadId}/complete`,
  );
  onProgress?.(100);
  return attachment;
}

export async function downloadBlob(path: string, fileName: string): Promise<void> {
  const response = await apiBlob(path);
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.click();
  URL.revokeObjectURL(url);
}
