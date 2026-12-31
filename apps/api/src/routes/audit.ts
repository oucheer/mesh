import type { FastifyInstance } from "fastify";
import { ERROR_CODES, type AuditEventListDTO } from "@mesh/contracts";
import { db } from "../db.js";
import { AppError } from "../errors.js";
import { requireAuth } from "../auth/session.js";
import { buildAuditCsv, buildAuditWhere, parseAuditFilters, toAuditDTO } from "../services/audit-query.js";

export function registerAuditRoutes(app: FastifyInstance): void {
  app.get("/v1/audit-events", async (request): Promise<AuditEventListDTO> => {
    const viewer = requireAuth(request);
    const query = request.query as Record<string, string | undefined>;
    const filters = parseAuditFilters(query);
    const limit = query.limit ? Number.parseInt(query.limit, 10) : 30;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "limit 必须在 1 到 100 之间");
    }
    const where = buildAuditWhere(viewer.id, filters);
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
    return {
      items: pageRows.map((row) => toAuditDTO(row, viewer.id)),
      nextBefore: hasMore ? pageRows.at(-1)?.id ?? null : null,
    };
  });

  app.get("/v1/audit-events/export", async (request, reply) => {
    const viewer = requireAuth(request);
    const query = request.query as Record<string, string | undefined>;
    const format = query.format ?? "csv";
    if (format !== "csv") {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "当前仅支持 format=csv");
    }
    const filters = parseAuditFilters(query);
    const rows = await db.auditEvent.findMany({
      where: buildAuditWhere(viewer.id, filters),
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 1000,
    });
    const { csv } = buildAuditCsv(rows, viewer.id);
    reply
      .header("Content-Type", "text/csv; charset=utf-8")
      .header("Content-Disposition", 'attachment; filename="mesh-audit-events.csv"')
      .header("Cache-Control", "private, no-store")
      .header("X-Content-Type-Options", "nosniff");
    return reply.send(csv);
  });
}
