import type { TaskArtifactDTO } from "@mesh/contracts";
import { ERROR_CODES } from "@mesh/contracts";
import { db } from "../db.js";
import { AppError } from "../errors.js";
import { recordAudit } from "./audit.js";
import { MAX_TASK_ARTIFACTS } from "./attachments.js";
import { saveObject } from "./storage.js";
import { assertContentClean } from "./content-scan.js";
import type { TaskWithRelations } from "./tasks.js";

export function toTaskArtifactDTO(row: {
  id: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: Date;
}): TaskArtifactDTO {
  return {
    id: row.id,
    fileName: row.fileName,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    createdAt: row.createdAt.toISOString(),
  };
}

/** 保存任务产物：仅允许已进入执行阶段（queued/processing）的任务写入，并记录任务事件与审计。 */
export async function addTaskArtifact(input: {
  task: TaskWithRelations;
  deviceId: string;
  fileName: string;
  mimeType: string;
  data: Buffer;
}): Promise<TaskArtifactDTO> {
  const existingCount = await db.taskArtifact.count({ where: { taskId: input.task.id } });
  if (existingCount >= MAX_TASK_ARTIFACTS) {
    throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, `每个任务最多保存 ${MAX_TASK_ARTIFACTS} 个产物`);
  }
  try {
    await assertContentClean(input.data);
  } catch (error) {
    if (
      error instanceof AppError &&
      (error.errorCode === ERROR_CODES.CONTENT_BLOCKED || error.errorCode === ERROR_CODES.SCAN_UNAVAILABLE)
    ) {
      await recordAudit(db, {
        actorUserId: input.task.ownerUserId,
        subjectUserId: input.task.requesterUserId,
        action: "task.artifact",
        resourceType: "task",
        resourceId: input.task.id,
        decision: "deny",
        detail: `device=${input.deviceId};scan=${error.errorCode}`,
      });
    }
    throw error;
  }
  const storageKey = await saveObject(input.data);
  const artifact = await db.taskArtifact.create({
    data: {
      taskId: input.task.id,
      fileName: input.fileName,
      mimeType: input.mimeType,
      sizeBytes: input.data.length,
      storageKey,
    },
  });
  await db.taskEvent.create({
    data: {
      taskId: input.task.id,
      type: "artifact",
      actorUserId: null,
      detail: `${input.fileName} (${artifact.sizeBytes} bytes)`,
    },
  });
  await recordAudit(db, {
    actorUserId: input.task.ownerUserId,
    subjectUserId: input.task.requesterUserId,
    action: "task.artifact",
    resourceType: "task",
    resourceId: input.task.id,
    decision: "allow",
    detail: `device=${input.deviceId};file=${input.fileName};bytes=${artifact.sizeBytes}`,
  });
  return toTaskArtifactDTO(artifact);
}
