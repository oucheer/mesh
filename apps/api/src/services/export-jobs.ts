import type { ExportJob } from "@prisma/client";
import { ERROR_CODES, type ExportJobDTO, type ExportJobKind } from "@mesh/contracts";
import { db } from "../db.js";
import { AppError } from "../errors.js";
import { recordAudit } from "./audit.js";
import { buildAuditCsv, buildAuditWhere, type AuditFilters } from "./audit-query.js";
import { buildPersonalExport } from "./personal-export.js";
import { deleteObject, readObject, saveObject } from "./storage.js";

export const EXPORT_JOB_TTL_MS = 24 * 60 * 60 * 1000;
const EXPORT_JOB_MAX_AUDIT_ROWS = 50_000;

export function toExportJobDTO(job: ExportJob): ExportJobDTO {
  return {
    id: job.id,
    kind: job.kind as ExportJobKind,
    status: job.status as ExportJobDTO["status"],
    fileName: job.fileName,
    sizeBytes: job.sizeBytes,
    rowCount: job.rowCount,
    errorCode: job.errorCode,
    createdAt: job.createdAt.toISOString(),
    startedAt: job.startedAt?.toISOString() ?? null,
    finishedAt: job.finishedAt?.toISOString() ?? null,
    expiresAt: job.expiresAt?.toISOString() ?? null,
  };
}

/** 将已校验的审计筛选条件序列化存入任务参数；时间转为 ISO 字符串。 */
export function serializeAuditFilters(filters: AuditFilters): Record<string, string> {
  const params: Record<string, string> = {};
  if (filters.action) params.action = filters.action;
  if (filters.decision) params.decision = filters.decision;
  if (filters.resourceType) params.resourceType = filters.resourceType;
  if (filters.actorUserId) params.actorUserId = filters.actorUserId;
  if (filters.subjectUserId) params.subjectUserId = filters.subjectUserId;
  if (filters.from) params.from = filters.from.toISOString();
  if (filters.to) params.to = filters.to.toISOString();
  return params;
}

export function parseStoredAuditFilters(raw: string): AuditFilters {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object") return {};
  const source = parsed as Record<string, unknown>;
  const filters: AuditFilters = {};
  for (const key of ["action", "decision", "resourceType", "actorUserId", "subjectUserId"] as const) {
    if (typeof source[key] === "string" && source[key]) filters[key] = source[key] as string;
  }
  if (typeof source.from === "string") {
    const date = new Date(source.from);
    if (!Number.isNaN(date.getTime())) filters.from = date;
  }
  if (typeof source.to === "string") {
    const date = new Date(source.to);
    if (!Number.isNaN(date.getTime())) filters.to = date;
  }
  return filters;
}

export async function createExportJob(input: {
  userId: string;
  kind: ExportJobKind;
  filters?: AuditFilters;
}): Promise<ExportJob> {
  const job = await db.exportJob.create({
    data: {
      userId: input.userId,
      kind: input.kind,
      paramsJson: input.kind === "audit" ? JSON.stringify(serializeAuditFilters(input.filters ?? {})) : "{}",
    },
  });
  scheduleExportProcessing();
  return job;
}

let processing = false;
let rerunRequested = false;

/** 进程内单并发队列：安排异步处理（不阻塞请求）。 */
export function scheduleExportProcessing(): void {
  setImmediate(() => {
    void processExportJobs().catch(() => undefined);
  });
}

/** 依次处理所有排队中的导出任务；同一时刻只有一个任务在运行。 */
export async function processExportJobs(): Promise<void> {
  if (processing) {
    rerunRequested = true;
    return;
  }
  processing = true;
  try {
    for (;;) {
      const next = await db.exportJob.findFirst({
        where: { status: "queued" },
        orderBy: { createdAt: "asc" },
      });
      if (!next) break;
      const claimed = await db.exportJob.updateMany({
        where: { id: next.id, status: "queued" },
        data: { status: "processing", startedAt: new Date() },
      });
      if (claimed.count !== 1) continue;
      await runExportJob(next);
    }
  } finally {
    processing = false;
    if (rerunRequested) {
      rerunRequested = false;
      scheduleExportProcessing();
    }
  }
}

async function runExportJob(job: ExportJob): Promise<void> {
  try {
    let buffer: Buffer;
    let fileName: string;
    let mimeType: string;
    let rowCount: number;
    if (job.kind === "personal") {
      const result = await buildPersonalExport(job.userId);
      buffer = Buffer.from(JSON.stringify(result.payload), "utf8");
      fileName = result.fileName;
      mimeType = "application/json; charset=utf-8";
      rowCount = 1;
      await recordAudit(db, {
        actorUserId: job.userId,
        action: "user.data_export",
        resourceType: "export_job",
        resourceId: job.id,
        detail: "async=true",
      });
    } else if (job.kind === "audit") {
      const filters = parseStoredAuditFilters(job.paramsJson);
      const where = buildAuditWhere(null, filters);
      const rows = await db.auditEvent.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: EXPORT_JOB_MAX_AUDIT_ROWS,
      });
      const { csv, rowCount: count } = buildAuditCsv(rows, null);
      buffer = Buffer.from(csv, "utf8");
      fileName = `mesh-audit-export-${job.id}.csv`;
      mimeType = "text/csv; charset=utf-8";
      rowCount = count;
    } else {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "不支持的导出任务类型");
    }
    const storageKey = await saveObject(buffer);
    const finishedAt = new Date();
    await db.exportJob.update({
      where: { id: job.id },
      data: {
        status: "completed",
        fileName,
        mimeType,
        sizeBytes: buffer.length,
        storageKey,
        rowCount,
        finishedAt,
        expiresAt: new Date(finishedAt.getTime() + EXPORT_JOB_TTL_MS),
      },
    });
  } catch (error) {
    await db.exportJob.update({
      where: { id: job.id },
      data: {
        status: "failed",
        errorCode: error instanceof AppError ? error.errorCode : "INTERNAL_ERROR",
        finishedAt: new Date(),
      },
    }).catch(() => undefined);
  }
}

export async function listExportJobs(userId: string, kind?: string): Promise<ExportJobDTO[]> {
  const rows = await db.exportJob.findMany({
    where: { userId, ...(kind === "personal" || kind === "audit" ? { kind } : {}) },
    orderBy: { createdAt: "desc" },
    take: 50,
  });
  return rows.map(toExportJobDTO);
}

export async function readExportJobResult(job: ExportJob): Promise<Buffer> {
  if (job.status !== "completed" || !job.storageKey) {
    if (job.status === "failed") {
      throw new AppError(409, ERROR_CODES.EXPORT_NOT_READY, "导出任务失败，请重新创建");
    }
    throw new AppError(409, ERROR_CODES.EXPORT_NOT_READY, "导出任务尚未完成");
  }
  if (job.expiresAt && job.expiresAt.getTime() <= Date.now()) {
    throw new AppError(410, ERROR_CODES.EXPORT_EXPIRED, "导出结果已过期，请重新创建导出任务");
  }
  try {
    return await readObject(job.storageKey);
  } catch {
    throw new AppError(404, ERROR_CODES.EXPORT_NOT_FOUND, "导出结果已不可用");
  }
}

/** 删除过期导出结果对象，供数据保留清理调用。 */
export async function removeExportJobObject(storageKey: string | null): Promise<void> {
  if (!storageKey) return;
  await deleteObject(storageKey).catch(() => undefined);
}
