import type { RetentionRunResultDTO } from "@mesh/contracts";
import { db } from "../db.js";
import { removeUploadTempDir } from "./storage.js";
import { removeExportJobObject } from "./export-jobs.js";

export const DEFAULT_AUDIT_RETENTION_DAYS = 180;
export const MAX_AUDIT_RETENTION_DAYS = 3650;

/** 读取审计日志保留天数；0 表示关闭自动清理，未设置时为 180 天。 */
export function getAuditRetentionDays(): number | null {
  const raw = process.env.MESH_AUDIT_RETENTION_DAYS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_AUDIT_RETENTION_DAYS;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > MAX_AUDIT_RETENTION_DAYS) {
    return DEFAULT_AUDIT_RETENTION_DAYS;
  }
  return parsed === 0 ? null : parsed;
}

/**
 * 数据保留清理：
 * - 超过保留期限的审计事件；
 * - 已过期或已消费的 OAuth 临时 state / 登录码；
 * - 已过期的附件分片上传会话与临时目录；
 * - 已过期的导出任务及其存储对象。
 */
export async function runRetention(options: {
  auditRetentionDays?: number | null;
} = {}): Promise<RetentionRunResultDTO> {
  const now = new Date();
  const retentionDays =
    options.auditRetentionDays !== undefined
      ? options.auditRetentionDays
      : getAuditRetentionDays();
  let auditEventsDeleted = 0;
  if (retentionDays !== null) {
    const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000);
    const deleted = await db.auditEvent.deleteMany({ where: { createdAt: { lt: cutoff } } });
    auditEventsDeleted = deleted.count;
  }

  const [oauthStates, oauthLoginCodes] = await Promise.all([
    db.oauthState.deleteMany({ where: { expiresAt: { lt: now } } }),
    db.oauthLoginCode.deleteMany({ where: { expiresAt: { lt: now } } }),
  ]);

  const expiredUploads = await db.attachmentUpload.findMany({
    where: { expiresAt: { lt: now } },
    select: { id: true },
  });
  for (const upload of expiredUploads) {
    await removeUploadTempDir(upload.id).catch(() => undefined);
  }
  const uploadsDeleted = expiredUploads.length
    ? await db.attachmentUpload.deleteMany({ where: { id: { in: expiredUploads.map((item) => item.id) } } })
    : { count: 0 };

  const expiredJobs = await db.exportJob.findMany({
    where: {
      expiresAt: { lt: now },
      status: { in: ["completed", "failed"] },
    },
    select: { id: true, storageKey: true },
  });
  for (const job of expiredJobs) {
    await removeExportJobObject(job.storageKey);
  }
  const jobsDeleted = expiredJobs.length
    ? await db.exportJob.deleteMany({ where: { id: { in: expiredJobs.map((item) => item.id) } } })
    : { count: 0 };

  // 早于 24 小时的设备接入请求（含已过期的待处理请求）不再保留。
  const staleRequestCutoff = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  await db.deviceRequest.deleteMany({ where: { expiresAt: { lt: staleRequestCutoff } } });

  return {
    auditRetentionDays: retentionDays,
    auditEventsDeleted,
    oauthStatesDeleted: oauthStates.count,
    oauthLoginCodesDeleted: oauthLoginCodes.count,
    uploadSessionsDeleted: uploadsDeleted.count,
    exportJobsDeleted: jobsDeleted.count,
  };
}
