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
  PERMISSION_DENIED: "PERMISSION_DENIED",
  PROVIDER_NOT_AVAILABLE: "PROVIDER_NOT_AVAILABLE",
  INTERNAL_ERROR: "INTERNAL_ERROR",
} as const;

export type ErrorCode = keyof typeof ERROR_CODES;

export type MessageType = "text" | "agent_reply" | "system_event" | "task_request";

/** 普通消息状态链；MVP 中 agent_reply 由网关直接回传入库。 */
export type DeliveryState =
  | "accepted"
  | "queued"
  | "delivered_to_gateway"
  | "processing"
  | "failed";

export type AgentProvider = "echo" | "codex" | "claude_code" | "workbuddy";

/** Provider 当前接入状态：未完成官方 PoC 的 Provider 一律为 unavailable。 */
export const PROVIDER_AVAILABILITY: Record<
  AgentProvider,
  { available: boolean; label: string; note: string }
> = {
  echo: {
    available: true,
    label: "Echo（演示）",
    note: "仅用于本地演示与测试，不是真实 Provider。",
  },
  codex: {
    available: false,
    label: "Codex",
    note: "需要 OpenAI 官方应用资格与 App Server 兼容性 PoC，未配置。",
  },
  claude_code: {
    available: false,
    label: "Claude Code",
    note: "需要 Anthropic 官方授权方式核验，未配置。",
  },
  workbuddy: {
    available: false,
    label: "WorkBuddy",
    note: "需要开放平台应用审批与 scope 授权，未配置。",
  },
};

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
  | { kind: "message.state"; messageId: string; conversationId: string; deliveryState: DeliveryState };

/** WebSocket（Gateway）协议事件 */
export type GatewayOutboundEvent =
  | { kind: "ready"; deviceId: string; pendingMessageIds: string[] }
  | { kind: "deliver"; messageId: string; conversationId: string; agentId: string; senderHandle: string; body: string; clientMessageId: string | null }
  | { kind: "revoke" };

export type GatewayInboundEvent =
  | { kind: "heartbeat" }
  | { kind: "ack"; messageId: string; state: "delivered_to_gateway" | "processing" | "failed"; errorCode?: string }
  | { kind: "agent_reply"; messageId: string; conversationId: string; agentId: string; body: string }
  | { kind: "agent_status"; agentId: string; status: "online" | "offline" };
