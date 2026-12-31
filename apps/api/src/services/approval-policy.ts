import {
  DEFAULT_APPROVAL_POLICY,
  ERROR_CODES,
  type ApprovalMode,
  type ApprovalRole,
  type TaskApprovalPolicy,
  type TaskScope,
  type TaskTool,
} from "@mesh/contracts";
import { AppError } from "../errors.js";

const APPROVAL_MODES: ApprovalMode[] = ["owner_only", "two_person"];
const TASK_TOOLS: TaskTool[] = ["read_files", "shell"];

function isTaskTool(value: unknown): value is TaskTool {
  return typeof value === "string" && TASK_TOOLS.includes(value as TaskTool);
}

/** 严格解析 API 传入的审批策略；任何未知字段或非法值都拒绝。 */
export function parseApprovalPolicy(input: unknown): TaskApprovalPolicy {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "approvalPolicy 必须为对象");
  }
  const raw = input as { mode?: unknown; tools?: unknown };
  const extraKeys = Object.keys(raw).filter((key) => key !== "mode" && key !== "tools");
  if (extraKeys.length > 0) {
    throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, `approvalPolicy 包含未知字段：${extraKeys.join(",")}`);
  }
  const mode = raw.mode ?? "owner_only";
  if (typeof mode !== "string" || !APPROVAL_MODES.includes(mode as ApprovalMode)) {
    throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "approvalPolicy.mode 仅支持 owner_only 或 two_person");
  }
  const toolsRaw = raw.tools ?? [];
  if (!Array.isArray(toolsRaw) || toolsRaw.length > TASK_TOOLS.length) {
    throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "approvalPolicy.tools 必须为工具数组");
  }
  const tools: TaskTool[] = [];
  for (const item of toolsRaw) {
    if (!isTaskTool(item)) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "approvalPolicy.tools 仅支持 read_files 或 shell");
    }
    if (!tools.includes(item)) tools.push(item);
  }
  return { mode: mode as ApprovalMode, tools };
}

/** 从数据库读取策略；历史数据或损坏数据回退为最严格的默认单级审批。 */
export function parseStoredApprovalPolicy(value: string): TaskApprovalPolicy {
  try {
    return parseApprovalPolicy(JSON.parse(value));
  } catch {
    return { ...DEFAULT_APPROVAL_POLICY };
  }
}

/**
 * 根据策略与任务 scope 计算审批角色顺序：
 * - owner_only：仅所有者；
 * - two_person 且 tools 为空：所有任务均为 [requester, owner]；
 * - two_person 且 tools 非空：仅当 scope.tools 命中条件工具时升级为 [requester, owner]，否则仅所有者。
 * 发起人先确认目标与范围，所有者保留最终执行决定权。
 */
export function resolveApprovalRoles(policy: TaskApprovalPolicy, scope: TaskScope): ApprovalRole[] {
  if (policy.mode !== "two_person") return ["owner"];
  if (policy.tools.length === 0) return ["requester", "owner"];
  const matched = scope.tools.some((tool) => policy.tools.includes(tool));
  return matched ? ["requester", "owner"] : ["owner"];
}
