/** MESH 共享契约：错误码、消息类型、投递状态与实时事件。 */

export const ERROR_CODES = {
  AUTH_REQUIRED: "AUTH_REQUIRED",
  AUTH_EXPIRED: "AUTH_EXPIRED",
  INVALID_CREDENTIALS: "INVALID_CREDENTIALS",
  VALIDATION_ERROR: "VALIDATION_ERROR",
  USER_NOT_FOUND: "USER_NOT_FOUND",
  HANDLE_TAKEN: "HANDLE_TAKEN",
  FRIEND_REQUEST_PENDING: "FRIEND_REQUEST_PENDING",
  FRIEND_REQUIRED: "FRIEND_REQUIRED",
  USER_BLOCKED: "USER_BLOCKED",
  RATE_LIMITED: "RATE_LIMITED",
  AGENT_NOT_FOUND: "AGENT_NOT_FOUND",
  AGENT_NOT_SHARED: "AGENT_NOT_SHARED",
  AGENT_OFFLINE: "AGENT_OFFLINE",
  DEVICE_NOT_FOUND: "DEVICE_NOT_FOUND",
  CONVERSATION_NOT_FOUND: "CONVERSATION_NOT_FOUND",
  MESSAGE_TYPE_NOT_ALLOWED: "MESSAGE_TYPE_NOT_ALLOWED",
  MESSAGE_DUPLICATE: "MESSAGE_DUPLICATE",
  MESSAGE_EXPIRED: "MESSAGE_EXPIRED",
  TASK_NOT_FOUND: "TASK_NOT_FOUND",
  TASK_NOT_CANCELLABLE: "TASK_NOT_CANCELLABLE",
  APPROVAL_REQUIRED: "APPROVAL_REQUIRED",
  TASK_EXPIRED: "TASK_EXPIRED",
  PERMISSION_DENIED: "PERMISSION_DENIED",
  PROVIDER_NOT_AVAILABLE: "PROVIDER_NOT_AVAILABLE",
  INTERNAL_ERROR: "INTERNAL_ERROR",
} as const;

export type ErrorCode = keyof typeof ERROR_CODES;

export type MessageType = "text" | "agent_reply" | "system_event" | "task_request";

/** 任务状态：只有人工审批通过后才允许 Gateway 执行。 */
export type TaskStatus =
  | "awaiting_approval"
  | "queued"
  | "processing"
  | "completed"
  | "failed"
  | "rejected"
  | "cancelled"
  | "expired";

export type TaskTool = "read_files" | "shell";

export interface TaskScope {
  tools: TaskTool[];
  allowedPaths: string[];
  timeoutSeconds: number;
}

export interface TaskApprovalDTO {
  id: string;
  decision: "approved" | "denied" | null;
  decisionNote: string | null;
  decidedAt: string | null;
  expiresAt: string;
}

export interface TaskDTO {
  id: string;
  conversationId: string;
  messageId: string;
  requesterUserId: string;
  ownerUserId: string;
  agentId: string;
  agentName: string;
  status: TaskStatus;
  goal: string;
  scope: TaskScope;
  approval: TaskApprovalDTO | null;
  resultBody: string | null;
  errorCode: string | null;
  attemptNumber: number;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface TaskEventDTO {
  id: string;
  taskId: string;
  type: string;
  actorUserId: string | null;
  detail: string | null;
  createdAt: string;
}

/** 普通消息状态链；MVP 中 agent_reply 由网关直接回传入库。 */
export type DeliveryState =
  | "accepted"
  | "queued"
  | "delivered_to_gateway"
  | "processing"
  | "failed";

export type AgentProvider = string;

export interface ProviderMetadata {
  label: string;
  note: string;
}

/** 常见本地 Provider 标识；自定义标识不需要官方授权即可接入。 */
export const KNOWN_PROVIDER_METADATA: Record<string, ProviderMetadata> = {
  echo: {
    label: "Echo（演示）",
    note: "仅用于本地演示与测试，不是真实 Provider。",
  },
  codex: {
    label: "Codex",
    note: "通过本地 Gateway 使用用户显式配置的命令接入。",
  },
  claude_code: {
    label: "Claude Code",
    note: "通过本地 Gateway 使用用户显式配置的命令接入。",
  },
  workbuddy: {
    label: "WorkBuddy",
    note: "通过本地 Gateway 使用用户显式配置的命令接入。",
  },
};

const AGENT_PROVIDER_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function normalizeAgentProvider(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, "_");
}

export function isValidAgentProvider(value: string): boolean {
  return AGENT_PROVIDER_PATTERN.test(normalizeAgentProvider(value));
}

export interface UserProfile {
  id: string;
  handle: string;
  nickname: string;
  avatarUrl: string | null;
  bio: string | null;
  presenceVisibility: "everyone" | "friends" | "nobody";
}

export interface SelfProfile extends UserProfile {
  profileVisibility: "everyone" | "friends" | "nobody";
  email?: string;
  createdAt: string;
}

export interface ConversationSummary {
  id: string;
  peer: UserProfile;
  peerPresence: "online" | "offline" | "unknown";
  lastMessageAt: string | null;
  lastMessagePreview: string | null;
  unreadCount: number;
}

export interface MessageDTO {
  id: string;
  conversationId: string;
  sequence: number;
  senderUserId: string;
  recipientUserId: string | null;
  targetAgentId: string | null;
  targetAgentName: string | null;
  type: MessageType;
  body: string;
  deliveryState: DeliveryState;
  correlationId: string | null;
  createdAt: string;
}

export interface AgentSummary {
  id: string;
  displayName: string;
  provider: AgentProvider;
  status: "online" | "offline";
  isDefaultReceiver: boolean;
  deviceId: string | null;
  sharedWithViewer: boolean;
}

export interface DeviceSummary {
  id: string;
  name: string;
  platform: string;
  status: "active" | "revoked";
  lastSeenAt: string | null;
  agentCount: number;
}

export interface FriendRequestDTO {
  id: string;
  sender: UserProfile;
  receiver: UserProfile;
  note: string | null;
  status: "pending" | "accepted" | "rejected" | "withdrawn";
  createdAt: string;
}

export interface FriendEntry {
  user: UserProfile;
  presence: "online" | "offline" | "unknown";
  conversationId: string | null;
}

/** WebSocket（浏览器客户端）事件 */
export type ClientEvent =
  | { kind: "conversation.message"; conversationId: string; message: MessageDTO }
  | { kind: "conversation.read"; conversationId: string; userId: string; lastReadSequence: number }
  | { kind: "friend.updated" }
  | { kind: "friend.request.received"; request: FriendRequestDTO }
  | { kind: "agent.updated"; agentId: string }
  | { kind: "message.state"; messageId: string; conversationId: string; deliveryState: DeliveryState }
  | { kind: "task.received"; task: TaskDTO }
  | { kind: "task.updated"; taskId: string; status: TaskStatus };

/** WebSocket（Gateway）协议事件 */
export type GatewayOutboundEvent =
  | { kind: "ready"; deviceId: string; pendingMessageIds: string[] }
  | { kind: "deliver"; messageId: string; conversationId: string; agentId: string; senderHandle: string; body: string; clientMessageId: string | null }
  | { kind: "deliver_task"; taskId: string; conversationId: string; agentId: string; goal: string; scope: TaskScope; expiresAt: string }
  | { kind: "cancel_task"; taskId: string }
  | { kind: "revoke" };

export type GatewayInboundEvent =
  | { kind: "heartbeat" }
  | { kind: "ack"; messageId: string; state: "delivered_to_gateway" | "processing" | "failed"; errorCode?: string }
  | { kind: "agent_reply"; messageId: string; conversationId: string; agentId: string; body: string }
  | { kind: "agent_status"; agentId: string; status: "online" | "offline" }
  | { kind: "task_update"; taskId: string; agentId: string; state: "processing" | "completed" | "failed"; resultBody?: string; errorCode?: string };
