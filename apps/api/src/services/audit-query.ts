import type { Prisma } from "@prisma/client";
import { ERROR_CODES, type AuditEventDTO } from "@mesh/contracts";
import { AppError } from "../errors.js";

export type AuditRow = {
  id: string;
  actorUserId: string | null;
  subjectUserId: string | null;
  action: string;
  resourceType: string | null;
  resourceId: string | null;
  decision: string | null;
  detail: string | null;
  createdAt: Date;
};

export type AuditFilters = {
  action?: string;
  decision?: string;
  resourceType?: string;
  actorUserId?: string;
  subjectUserId?: string;
  from?: Date;
  to?: Date;
};

function parseDateBoundary(value: string, label: string): Date {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, `${label} 时间格式无效`);
  }
  return parsed;
}

export function parseAuditFilters(
  query: Record<string, string | undefined>,
  options: { allowAdminFilters?: boolean } = {},
): AuditFilters {
  const filters: AuditFilters = {};
  const action = query.action?.trim();
  if (action) {
    if (action.length > 80) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "action 过滤条件过长");
    }
    filters.action = action;
  }
  const decision = query.decision?.trim();
  if (decision) {
    if (decision !== "allow" && decision !== "deny") {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "decision 仅支持 allow 或 deny");
    }
    filters.decision = decision;
  }
  const resourceType = query.resourceType?.trim();
  if (resourceType) {
    if (resourceType.length > 60) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "resourceType 过滤条件过长");
    }
    filters.resourceType = resourceType;
  }
  if (options.allowAdminFilters) {
    const actorUserId = query.actorUserId?.trim();
    if (actorUserId) {
      if (actorUserId.length > 64) {
        throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "actorUserId 过滤条件过长");
      }
      filters.actorUserId = actorUserId;
    }
    const subjectUserId = query.subjectUserId?.trim();
    if (subjectUserId) {
      if (subjectUserId.length > 64) {
        throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "subjectUserId 过滤条件过长");
      }
      filters.subjectUserId = subjectUserId;
    }
    const from = query.from?.trim();
    const to = query.to?.trim();
    if (from) filters.from = parseDateBoundary(from, "from");
    if (to) filters.to = parseDateBoundary(to, "to");
    if (filters.from && filters.to && filters.from.getTime() > filters.to.getTime()) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "from 不能晚于 to");
    }
  }
  return filters;
}

/** viewerId 为 null 表示管理员全量审计视图；否则仅限与本人相关的事件。 */
export function buildAuditWhere(viewerId: string | null, filters: AuditFilters): Prisma.AuditEventWhereInput {
  const conditions: Prisma.AuditEventWhereInput[] = [];
  if (viewerId) {
    conditions.push({ OR: [{ actorUserId: viewerId }, { subjectUserId: viewerId }] });
  }
  if (filters.action) conditions.push({ action: filters.action });
  if (filters.decision) conditions.push({ decision: filters.decision });
  if (filters.resourceType) conditions.push({ resourceType: filters.resourceType });
  if (filters.actorUserId) conditions.push({ actorUserId: filters.actorUserId });
  if (filters.subjectUserId) conditions.push({ subjectUserId: filters.subjectUserId });
  if (filters.from || filters.to) {
    conditions.push({
      createdAt: {
        ...(filters.from ? { gte: filters.from } : {}),
        ...(filters.to ? { lte: filters.to } : {}),
      },
    });
  }
  return conditions.length ? { AND: conditions } : {};
}

export function toAuditDTO(row: AuditRow, viewerId: string | null): AuditEventDTO {
  if (!viewerId) {
    return {
      id: row.id,
      action: row.action,
      resourceType: row.resourceType,
      resourceId: row.resourceId,
      decision: row.decision,
      detail: row.detail,
      role: "admin",
      actorUserId: row.actorUserId,
      subjectUserId: row.subjectUserId,
      createdAt: row.createdAt.toISOString(),
    };
  }
  return {
    id: row.id,
    action: row.action,
    resourceType: row.resourceType,
    resourceId: row.resourceId,
    decision: row.decision,
    detail: row.detail,
    role: row.actorUserId === viewerId ? "actor" : "subject",
    createdAt: row.createdAt.toISOString(),
  };
}

export function csvCell(value: string | null | undefined): string {
  let text = value ?? "";
  // 防止表格软件把以公式前缀开头的单元格当作公式执行。
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

/** 生成带 BOM 的审计 CSV。管理员全量导出额外包含 actor/subject 用户 ID 列。 */
export function buildAuditCsv(
  rows: AuditRow[],
  viewerId: string | null,
): { csv: string; rowCount: number } {
  const admin = viewerId === null;
  const header = admin
    ? ["created_at", "role", "actor_user_id", "subject_user_id", "action", "resource_type", "resource_id", "decision", "detail"]
    : ["created_at", "role", "action", "resource_type", "resource_id", "decision", "detail"];
  const lines = [header.join(",")];
  for (const row of rows) {
    const dto = toAuditDTO(row, viewerId);
    const cells = admin
      ? [
          dto.createdAt,
          dto.role,
          dto.actorUserId,
          dto.subjectUserId,
          dto.action,
          dto.resourceType,
          dto.resourceId,
          dto.decision,
          dto.detail,
        ]
      : [dto.createdAt, dto.role, dto.action, dto.resourceType, dto.resourceId, dto.decision, dto.detail];
    lines.push(cells.map((cell) => csvCell(cell)).join(","));
  }
  return { csv: `\uFEFF${lines.join("\r\n")}\r\n`, rowCount: rows.length };
}
