import type { FastifyInstance } from "fastify";
import {
  ERROR_CODES,
  type AuditEventListDTO,
  type RetentionRunResultDTO,
} from "@mesh/contracts";
import { db } from "../db.js";
import { AppError } from "../errors.js";
import { requireAdmin } from "../auth/session.js";
import { recordAudit } from "../services/audit.js";
import { buildAuditWhere, parseAuditFilters, toAuditDTO } from "../services/audit-query.js";
import {
  getAuditRetentionDays,
  MAX_AUDIT_RETENTION_DAYS,
  runRetention,
} from "../services/retention.js";

/**
 * 管理员运维接口：
 * - 全量安全审计查询（不返回消息正文，审计本身不记录私聊内容）；
 * - 数据保留期限查询与手动触发清理。
 * 管理员身份每次按数据库中的 role 实时校验；授予/撤销使用 `pnpm --filter @mesh/api admin:set`。
 */
export function registerAdminRoutes(app: FastifyInstance): void {
  app.get("/v1/admin/audit-events", async (request): Promise<AuditEventListDTO> => {
    const admin = await requireAdmin(request);
    const query = request.query as Record<string, string | undefined>;
    const filters = parseAuditFilters(query, { allowAdminFilters: true });
    const limit = query.limit ? Number.parseInt(query.limit, 10) : 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "limit 必须在 1 到 100 之间");
    }
    const where = buildAuditWhere(null, filters);
    const before = query.before?.trim();
    let cursor: { id: string } | undefined;
    if (before) {
      const cursorRow = await db.auditEvent.findFirst({
        where: { AND: [{ id: before }, where] },
        select: { id: true },
      });
      if (!cursorRow) {
        throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "before 游标无效");
      }
      cursor = { id: cursorRow.id };
    }
    const rows = await db.auditEvent.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit + 1,
      ...(cursor ? { cursor, skip: 1 } : {}),
    });
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    await recordAudit(db, {
      actorUserId: admin.id,
      action: "admin.audit.query",
      resourceType: "audit_event",
      detail: [
        filters.action ? `action=${filters.action}` : null,
        filters.actorUserId ? `actor=${filters.actorUserId}` : null,
        filters.subjectUserId ? `subject=${filters.subjectUserId}` : null,
        filters.decision ? `decision=${filters.decision}` : null,
      ]
        .filter(Boolean)
        .join(";") || undefined,
    });
    return {
      items: pageRows.map((row) => toAuditDTO(row, null)),
      nextBefore: hasMore ? pageRows.at(-1)?.id ?? null : null,
    };
  });

  app.get("/v1/admin/retention", async (request) => {
    await requireAdmin(request);
    return {
      auditRetentionDays: getAuditRetentionDays(),
      exportJobTtlHours: 24,
      maxAuditRetentionDays: MAX_AUDIT_RETENTION_DAYS,
    };
  });

  app.post("/v1/admin/retention/run", async (request): Promise<RetentionRunResultDTO> => {
    const admin = await requireAdmin(request);
    const body = (request.body ?? {}) as { olderThanDays?: unknown };
    let override: number | null | undefined;
    if (body.olderThanDays !== undefined) {
      if (
        typeof body.olderThanDays !== "number" ||
        !Number.isInteger(body.olderThanDays) ||
        body.olderThanDays < 1 ||
        body.olderThanDays > MAX_AUDIT_RETENTION_DAYS
      ) {
        throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "olderThanDays 必须为 1 到 3650 的整数");
      }
      override = body.olderThanDays;
    }
    const result = await runRetention({ auditRetentionDays: override });
    await recordAudit(db, {
      actorUserId: admin.id,
      action: "admin.retention.run",
      resourceType: "retention",
      detail: `audit_days=${result.auditRetentionDays ?? "disabled"};audit=${result.auditEventsDeleted};oauth_states=${result.oauthStatesDeleted};oauth_codes=${result.oauthLoginCodesDeleted};uploads=${result.uploadSessionsDeleted};export_jobs=${result.exportJobsDeleted}`,
    });
    return result;
  });
}
