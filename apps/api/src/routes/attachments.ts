import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { ERROR_CODES } from "@mesh/contracts";
import { db } from "../db.js";
import { AppError } from "../errors.js";
import { requireAuth } from "../auth/session.js";
import { recordAudit } from "../services/audit.js";
import { consume } from "../services/rate-limit.js";
import { assertContentClean } from "../services/content-scan.js";
import { areFriends, hasBlockBetween } from "./friends.js";
import {
  assertAllowedMimeType,
  CHUNK_SIZE,
  decodeBase64Strict,
  MAX_ATTACHMENT_BYTES,
  MAX_CHUNKED_ATTACHMENT_BYTES,
  sanitizeFileName,
  toAttachmentDTO,
  UPLOAD_SESSION_TTL_MS,
} from "../services/attachments.js";
import {
  readObject,
  removeUploadTempDir,
  saveObject,
  uploadTempDir,
} from "../services/storage.js";

export { MAX_ATTACHMENT_BYTES, toAttachmentDTO } from "../services/attachments.js";

async function scanUploadOrReject(viewerId: string, data: Buffer, context: string): Promise<void> {
  try {
    await assertContentClean(data);
  } catch (error) {
    if (
      error instanceof AppError &&
      (error.errorCode === ERROR_CODES.CONTENT_BLOCKED || error.errorCode === ERROR_CODES.SCAN_UNAVAILABLE)
    ) {
      await recordAudit(db, {
        actorUserId: viewerId,
        action: "attachment.scan",
        resourceType: "attachment",
        decision: "deny",
        detail: `context=${context};result=${error.errorCode}`,
      });
    }
    throw error;
  }
}

async function loadOwnedUpload(uploadId: string, userId: string) {
  const upload = await db.attachmentUpload.findUnique({ where: { id: uploadId } });
  if (!upload || upload.uploaderUserId !== userId) {
    throw new AppError(404, ERROR_CODES.VALIDATION_ERROR, "上传会话不存在");
  }
  if (upload.expiresAt.getTime() <= Date.now() && !upload.completedAt) {
    await removeUploadTempDir(upload.id).catch(() => undefined);
    await db.attachmentUpload.delete({ where: { id: upload.id } }).catch(() => undefined);
    throw new AppError(404, ERROR_CODES.VALIDATION_ERROR, "上传会话已过期，请重新上传");
  }
  return upload;
}

export function registerAttachmentRoutes(app: FastifyInstance): void {
  app.post("/v1/attachments", { bodyLimit: 8 * 1024 * 1024 }, async (request, reply) => {
    const viewer = requireAuth(request);
    if (!consume(`attachment-upload:${viewer.id}`, 30, 60 * 1000)) {
      throw new AppError(429, ERROR_CODES.RATE_LIMITED, "附件上传过于频繁，请稍后再试");
    }
    const body = request.body as {
      fileName?: string;
      mimeType?: string;
      dataBase64?: string;
    };
    const fileName = sanitizeFileName(body.fileName);
    const mimeType = assertAllowedMimeType(body.mimeType);
    const data = decodeBase64Strict(body.dataBase64, MAX_ATTACHMENT_BYTES);
    await scanUploadOrReject(viewer.id, data, "single");
    const storageKey = await saveObject(data);
    const attachment = await db.attachment.create({
      data: {
        uploaderUserId: viewer.id,
        fileName,
        mimeType,
        sizeBytes: data.length,
        storageKey,
      },
    });
    await recordAudit(db, {
      actorUserId: viewer.id,
      action: "attachment.upload",
      resourceType: "attachment",
      resourceId: attachment.id,
      detail: `type=${mimeType};bytes=${data.length}`,
    });
    reply.code(201);
    return toAttachmentDTO(attachment);
  });

  // 分片上传：初始化会话（1MB 分片，最大 20MB，1 小时内有效）
  app.post("/v1/attachments/uploads", async (request, reply) => {
    const viewer = requireAuth(request);
    if (!consume(`attachment-upload:${viewer.id}`, 30, 60 * 1000)) {
      throw new AppError(429, ERROR_CODES.RATE_LIMITED, "附件上传过于频繁，请稍后再试");
    }
    const body = request.body as {
      fileName?: string;
      mimeType?: string;
      sizeBytes?: unknown;
    };
    const fileName = sanitizeFileName(body.fileName);
    const mimeType = assertAllowedMimeType(body.mimeType);
    const sizeBytes = body.sizeBytes;
    if (
      typeof sizeBytes !== "number" ||
      !Number.isInteger(sizeBytes) ||
      sizeBytes < 1 ||
      sizeBytes > MAX_CHUNKED_ATTACHMENT_BYTES
    ) {
      throw new AppError(413, ERROR_CODES.VALIDATION_ERROR, "附件大小必须在 1 字节到 20MB 之间");
    }
    const chunkCount = Math.ceil(sizeBytes / CHUNK_SIZE);
    const expiresAt = new Date(Date.now() + UPLOAD_SESSION_TTL_MS);
    const upload = await db.attachmentUpload.create({
      data: {
        uploaderUserId: viewer.id,
        fileName,
        mimeType,
        sizeBytes,
        chunkSize: CHUNK_SIZE,
        chunkCount,
        expiresAt,
      },
    });
    await mkdir(uploadTempDir(upload.id), { recursive: true });
    reply.code(201);
    return {
      uploadId: upload.id,
      chunkSize: upload.chunkSize,
      chunkCount: upload.chunkCount,
      expiresAt: upload.expiresAt.toISOString(),
    };
  });

  app.put(
    "/v1/attachments/uploads/:uploadId/chunks/:index",
    { bodyLimit: 2 * 1024 * 1024 },
    async (request) => {
      const viewer = requireAuth(request);
      const params = request.params as { uploadId?: string; index?: string };
      if (!consume(`attachment-chunk:${viewer.id}`, 600, 60 * 1000)) {
        throw new AppError(429, ERROR_CODES.RATE_LIMITED, "附件上传过于频繁，请稍后再试");
      }
      const upload = await loadOwnedUpload(params.uploadId ?? "", viewer.id);
      if (upload.completedAt) {
        throw new AppError(409, ERROR_CODES.VALIDATION_ERROR, "上传会话已完成");
      }
      const index = Number.parseInt(params.index ?? "", 10);
      if (!Number.isInteger(index) || index < 0 || index >= upload.chunkCount) {
        throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "分片序号无效");
      }
      const body = request.body as { dataBase64?: string };
      const expectedBytes =
        index === upload.chunkCount - 1
          ? upload.sizeBytes - upload.chunkSize * (upload.chunkCount - 1)
          : upload.chunkSize;
      const data = decodeBase64Strict(body.dataBase64, upload.chunkSize);
      if (data.length !== expectedBytes) {
        throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "分片大小不符合预期");
      }
      const dir = uploadTempDir(upload.id);
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, `${index}.part`), data);
      return { received: index };
    },
  );

  app.post("/v1/attachments/uploads/:uploadId/complete", async (request, reply) => {
    const viewer = requireAuth(request);
    const params = request.params as { uploadId?: string };
    const upload = await loadOwnedUpload(params.uploadId ?? "", viewer.id);
    if (upload.completedAt && upload.attachmentId) {
      const existing = await db.attachment.findUnique({ where: { id: upload.attachmentId } });
      if (existing) return toAttachmentDTO(existing);
    }
    const parts: Buffer[] = [];
    try {
      for (let index = 0; index < upload.chunkCount; index += 1) {
        parts.push(await readFile(path.join(uploadTempDir(upload.id), `${index}.part`)));
      }
    } catch {
      throw new AppError(400, ERROR_CODES.UPLOAD_INCOMPLETE, "分片尚未全部上传，无法完成合并");
    }
    const data = Buffer.concat(parts);
    if (data.length !== upload.sizeBytes) {
      throw new AppError(400, ERROR_CODES.UPLOAD_INCOMPLETE, "分片合并后大小与声明不一致");
    }
    try {
      await scanUploadOrReject(viewer.id, data, "chunked");
    } catch (error) {
      if (error instanceof AppError && error.errorCode === ERROR_CODES.CONTENT_BLOCKED) {
        await removeUploadTempDir(upload.id).catch(() => undefined);
        await db.attachmentUpload.delete({ where: { id: upload.id } }).catch(() => undefined);
      }
      throw error;
    }
    const storageKey = await saveObject(data);
    const attachment = await db.attachment.create({
      data: {
        uploaderUserId: viewer.id,
        fileName: upload.fileName,
        mimeType: upload.mimeType,
        sizeBytes: data.length,
        storageKey,
      },
    });
    await db.attachmentUpload.update({
      where: { id: upload.id },
      data: { completedAt: new Date(), attachmentId: attachment.id },
    });
    await removeUploadTempDir(upload.id).catch(() => undefined);
    await recordAudit(db, {
      actorUserId: viewer.id,
      action: "attachment.upload",
      resourceType: "attachment",
      resourceId: attachment.id,
      detail: `type=${upload.mimeType};bytes=${data.length};chunked=true`,
    });
    reply.code(201);
    return toAttachmentDTO(attachment);
  });

  app.delete("/v1/attachments/uploads/:uploadId", async (request) => {
    const viewer = requireAuth(request);
    const params = request.params as { uploadId?: string };
    const upload = await loadOwnedUpload(params.uploadId ?? "", viewer.id);
    if (upload.completedAt) {
      throw new AppError(409, ERROR_CODES.VALIDATION_ERROR, "上传会话已完成，无法取消");
    }
    await removeUploadTempDir(upload.id).catch(() => undefined);
    await db.attachmentUpload.delete({ where: { id: upload.id } });
    return { ok: true };
  });

  app.get("/v1/attachments/:attachmentId", async (request, reply) => {
    const viewer = requireAuth(request);
    const params = request.params as { attachmentId?: string };
    const attachment = await db.attachment.findUnique({
      where: { id: params.attachmentId ?? "" },
      include: {
        message: {
          include: { conversation: { include: { members: { select: { userId: true } } } } },
        },
      },
    });
    if (!attachment) {
      throw new AppError(404, ERROR_CODES.VALIDATION_ERROR, "附件不存在");
    }
    if (!attachment.message) {
      // 尚未绑定消息的附件只有上传者本人可以读取。
      if (attachment.uploaderUserId !== viewer.id) {
        throw new AppError(404, ERROR_CODES.VALIDATION_ERROR, "附件不存在");
      }
    } else {
      const conversation = attachment.message.conversation;
      const members = conversation.members.map((member) => member.userId);
      if (!members.includes(viewer.id)) {
        throw new AppError(404, ERROR_CODES.VALIDATION_ERROR, "附件不存在");
      }
      // 群聊附件按群成员身份访问（入群即可读群内历史附件，退群/被移除后不可再读）；私聊保留好友/拉黑校验。
      if (conversation.type === "direct") {
        const peerId = members.find((id) => id !== viewer.id);
        if (peerId) {
          if (await hasBlockBetween(viewer.id, peerId)) {
            throw new AppError(403, ERROR_CODES.USER_BLOCKED, "当前关系状态无法访问该附件");
          }
          if (!(await areFriends(viewer.id, peerId))) {
            throw new AppError(403, ERROR_CODES.FRIEND_REQUIRED, "仅好友关系存续期间可以访问会话附件");
          }
        }
      }
    }
    let content: Buffer;
    try {
      content = await readObject(attachment.storageKey);
    } catch {
      throw new AppError(404, ERROR_CODES.VALIDATION_ERROR, "附件文件已不可用");
    }
    reply
      .header("Content-Type", attachment.mimeType)
      .header("Content-Length", String(content.length))
      .header("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(attachment.fileName)}`)
      .header("X-Content-Type-Options", "nosniff")
      .header("Cache-Control", "private, no-store");
    return reply.send(content);
  });
}
