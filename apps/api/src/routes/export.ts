import type { FastifyInstance } from "fastify";
import {
  ERROR_CODES,
  type ExportJobListDTO,
} from "@mesh/contracts";
import { db } from "../db.js";
import { AppError } from "../errors.js";
import { requireAdmin, requireAuth } from "../auth/session.js";
import { recordAudit } from "../services/audit.js";
import { consume } from "../services/rate-limit.js";
import { parseAuditFilters } from "../services/audit-query.js";
import { buildPersonalExport } from "../services/personal-export.js";
import {
  createExportJob,
  listExportJobs,
  readExportJobResult,
  toExportJobDTO,
} from "../services/export-jobs.js";

const EXPORT_KINDS = new Set(["personal", "audit"]);

function stringFilterMap(raw: unknown): Record<string, string | undefined> {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "filters 必须为对象");
  }
  const map: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value === undefined || value === null) continue;
    if (typeof value !== "string") {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "过滤条件字段必须为字符串");
    }
    map[key] = value;
  }
  return map;
}

async function loadOwnedJob(jobId: string, userId: string) {
  const job = await db.exportJob.findUnique({ where: { id: jobId } });
  if (!job || job.userId !== userId) {
    throw new AppError(404, ERROR_CODES.EXPORT_NOT_FOUND, "导出任务不存在");
  }
  return job;
}

/**
 * 个人数据导出（可携带权）与后台导出任务：
 * - 仅导出与当前登录用户相关的数据，不包含其他用户的私有会话内容；
 * - 不包含密码哈希、会话令牌、设备凭证摘要、配对码、OAuth state/登录码摘要或任何存储内部路径；
 * - 后台任务结果写入私有存储，24 小时内仅创建者可下载。
 */
export function registerExportRoutes(app: FastifyInstance): void {
  app.get("/v1/me/export", async (request, reply) => {
    const auth = requireAuth(request);
    if (!consume(`data-export:${auth.id}`, 5, 60 * 60 * 1000)) {
      throw new AppError(429, ERROR_CODES.RATE_LIMITED, "数据导出过于频繁，请稍后再试");
    }
    const { payload, fileName } = await buildPersonalExport(auth.id);
    await recordAudit(db, {
      actorUserId: auth.id,
      action: "user.data_export",
      resourceType: "user",
      resourceId: auth.id,
    });
    reply.header("Content-Disposition", `attachment; filename="${fileName}"`);
    reply.header("Cache-Control", "no-store");
    return payload;
  });

  /** 创建后台导出任务：personal（个人数据 JSON）或 audit（需管理员，全量审计 CSV）。 */
  app.post("/v1/exports", async (request, reply) => {
    const body = (request.body ?? {}) as { kind?: unknown; filters?: unknown };
    if (typeof body.kind !== "string" || !EXPORT_KINDS.has(body.kind)) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "kind 仅支持 personal 或 audit");
    }
    if (body.kind === "audit") {
      const admin = await requireAdmin(request);
      if (!consume(`audit-export:${admin.id}`, 20, 60 * 60 * 1000)) {
        throw new AppError(429, ERROR_CODES.RATE_LIMITED, "审计导出过于频繁，请稍后再试");
      }
      const filters = parseAuditFilters(stringFilterMap(body.filters), { allowAdminFilters: true });
      const job = await createExportJob({ userId: admin.id, kind: "audit", filters });
      await recordAudit(db, {
        actorUserId: admin.id,
        action: "admin.audit.export.request",
        resourceType: "export_job",
        resourceId: job.id,
        detail: `action=${filters.action ?? ""};actor=${filters.actorUserId ?? ""};subject=${filters.subjectUserId ?? ""}`,
      });
      reply.code(202);
      return toExportJobDTO(job);
    }
    const auth = requireAuth(request);
    if (!consume(`data-export:${auth.id}`, 5, 60 * 60 * 1000)) {
      throw new AppError(429, ERROR_CODES.RATE_LIMITED, "数据导出过于频繁，请稍后再试");
    }
    const job = await createExportJob({ userId: auth.id, kind: "personal" });
    await recordAudit(db, {
      actorUserId: auth.id,
      action: "user.data_export",
      resourceType: "export_job",
      resourceId: job.id,
      detail: "async=queued",
    });
    reply.code(202);
    return toExportJobDTO(job);
  });

  app.get("/v1/exports", async (request): Promise<ExportJobListDTO> => {
    const auth = requireAuth(request);
    const query = request.query as { kind?: string };
    if (query.kind !== undefined && query.kind !== "" && !EXPORT_KINDS.has(query.kind)) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "kind 仅支持 personal 或 audit");
    }
    return { items: await listExportJobs(auth.id, query.kind || undefined) };
  });

  app.get("/v1/exports/:jobId", async (request) => {
    const auth = requireAuth(request);
    const params = request.params as { jobId?: string };
    const job = await loadOwnedJob(params.jobId ?? "", auth.id);
    return toExportJobDTO(job);
  });

  app.get("/v1/exports/:jobId/download", async (request, reply) => {
    const auth = requireAuth(request);
    const params = request.params as { jobId?: string };
    const job = await loadOwnedJob(params.jobId ?? "", auth.id);
    if (job.kind === "audit") {
      await requireAdmin(request);
    }
    const content = await readExportJobResult(job);
    await recordAudit(db, {
      actorUserId: auth.id,
      action: "export.download",
      resourceType: "export_job",
      resourceId: job.id,
      detail: `kind=${job.kind}`,
    });
    const fileName = job.fileName ?? `mesh-export-${job.id}`;
    reply
      .header("Content-Type", job.mimeType ?? "application/octet-stream")
      .header("Content-Length", String(content.length))
      .header("Content-Disposition", `attachment; filename="${fileName.replace(/["\r\n]/g, "_")}"`)
      .header("Cache-Control", "private, no-store")
      .header("X-Content-Type-Options", "nosniff");
    return reply.send(content);
  });
}
