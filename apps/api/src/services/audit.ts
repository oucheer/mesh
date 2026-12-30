import type { PrismaClient } from "@prisma/client";

interface AuditInput {
  actorUserId?: string | null;
  subjectUserId?: string | null;
  action: string;
  resourceType?: string;
  resourceId?: string;
  decision?: "allow" | "deny";
  detail?: string;
}

export async function recordAudit(db: PrismaClient, input: AuditInput): Promise<void> {
  await db.auditEvent.create({
    data: {
      actorUserId: input.actorUserId ?? null,
      subjectUserId: input.subjectUserId ?? null,
      action: input.action,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      decision: input.decision,
      detail: input.detail,
    },
  });
}
