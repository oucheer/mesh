/** MESH 共享契约：错误码、消息类型、投递状态与实时事件。 */

export const ERROR_CODES = {
  AUTH_REQUIRED: "AUTH_REQUIRED",
  AUTH_EXPIRED: "AUTH_EXPIRED",
  INVALID_CREDENTIALS: "INVALID_CREDENTIALS",
  VALIDATION_ERROR: "VALIDATION_ERROR",
  USER_NOT_FOUND: "USER_NOT_FOUND",
  HANDLE_TAKEN: "HANDLE_TAKEN",
  FRIEND_REQUEST_PENDING: "FRIEND_REQUEST_PENDING",
  FRIEND_REQUEST_NOT_ALLOWED: "FRIEND_REQUEST_NOT_ALLOWED",
  FRIEND_REQUIRED: "FRIEND_REQUIRED",
  USER_BLOCKED: "USER_BLOCKED",
  RATE_LIMITED: "RATE_LIMITED",
  AGENT_NOT_FOUND: "AGENT_NOT_FOUND",
  AGENT_NOT_SHARED: "AGENT_NOT_SHARED",
  AGENT_OFFLINE: "AGENT_OFFLINE",
  AGENT_ALREADY_BOUND: "AGENT_ALREADY_BOUND",
  DEVICE_NOT_FOUND: "DEVICE_NOT_FOUND",
  DEVICE_OFFLINE: "DEVICE_OFFLINE",
  DEVICE_REQUEST_INVALID: "DEVICE_REQUEST_INVALID",
  CONVERSATION_NOT_FOUND: "CONVERSATION_NOT_FOUND",
  GROUP_FULL: "GROUP_FULL",
  ALREADY_MEMBER: "ALREADY_MEMBER",
  INVITE_INVALID: "INVITE_INVALID",
  JOIN_REQUEST_NOT_FOUND: "JOIN_REQUEST_NOT_FOUND",
  MESSAGE_TYPE_NOT_ALLOWED: "MESSAGE_TYPE_NOT_ALLOWED",
  MESSAGE_DUPLICATE: "MESSAGE_DUPLICATE",
  MESSAGE_EXPIRED: "MESSAGE_EXPIRED",
  TASK_NOT_FOUND: "TASK_NOT_FOUND",
  TASK_NOT_CANCELLABLE: "TASK_NOT_CANCELLABLE",
  TASK_NOT_PENDING: "TASK_NOT_PENDING",
  TASK_NOT_RETRYABLE: "TASK_NOT_RETRYABLE",
  APPROVAL_REQUIRED: "APPROVAL_REQUIRED",
  APPROVAL_STEP_PENDING: "APPROVAL_STEP_PENDING",
  TASK_EXPIRED: "TASK_EXPIRED",
  OAUTH_NOT_CONFIGURED: "OAUTH_NOT_CONFIGURED",
  OAUTH_STATE_INVALID: "OAUTH_STATE_INVALID",
  OAUTH_EXCHANGE_FAILED: "OAUTH_EXCHANGE_FAILED",
  OAUTH_IDENTITY_CONFLICT: "OAUTH_IDENTITY_CONFLICT",
  OAUTH_NOT_BOUND: "OAUTH_NOT_BOUND",
  IDENTITY_NOT_FOUND: "IDENTITY_NOT_FOUND",
  NOTIFICATION_NOT_FOUND: "NOTIFICATION_NOT_FOUND",
  UPLOAD_INCOMPLETE: "UPLOAD_INCOMPLETE",
  CONTENT_BLOCKED: "CONTENT_BLOCKED",
  SCAN_UNAVAILABLE: "SCAN_UNAVAILABLE",
  EXPORT_NOT_FOUND: "EXPORT_NOT_FOUND",
  EXPORT_NOT_READY: "EXPORT_NOT_READY",
  EXPORT_EXPIRED: "EXPORT_EXPIRED",
  PERMISSION_DENIED: "PERMISSION_DENIED",
  PROVIDER_NOT_AVAILABLE: "PROVIDER_NOT_AVAILABLE",
  INTERNAL_ERROR: "INTERNAL_ERROR",
} as const;

export type ErrorCode = keyof typeof ERROR_CODES;

export type MessageType = "text" | "attachment" | "agent_reply" | "system_event" | "task_request" | "task_update";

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

export type ApprovalMode = "owner_only" | "two_person";

export type ApprovalRole = "requester" | "owner";

/**
 * Agent 任务审批策略（由 Agent 所有者配置）：
 * - owner_only：仅 Agent 所有者单级审批；
 * - two_person：高风险任务需发起人先确认目标与范围，再由所有者批准。
 * tools 为空表示所有任务都需要双人确认；非空时仅当任务 scope.tools 与 tools 有交集才升级。
 */
export interface TaskApprovalPolicy {
  mode: ApprovalMode;
  tools: TaskTool[];
}

export const DEFAULT_APPROVAL_POLICY: TaskApprovalPolicy = { mode: "owner_only", tools: [] };

export interface TaskScope {
  tools: TaskTool[];
  allowedPaths: string[];
  timeoutSeconds: number;
}

export interface TaskApprovalDTO {
  id: string;
  step: number;
  approverUserId: string;
  approverRole: ApprovalRole;
  decision: "approved" | "denied" | null;
  decisionNote: string | null;
  decidedAt: string | null;
  expiresAt: string;
}

export interface TaskArtifactDTO {
  id: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: string;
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
  /** 兼容字段：Agent 所有者对应（或第一个）审批步骤。 */
  approval: TaskApprovalDTO | null;
  /** 完整审批链，按 step 升序；任一时刻只有第一个未决步骤可由其 approverUserId 审批。 */
  approvals: TaskApprovalDTO[];
  resultBody: string | null;
  errorCode: string | null;
  attemptNumber: number;
  retryOfTaskId: string | null;
  artifacts: TaskArtifactDTO[];
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  /** 相对当前查看者的会话对端公开资料，用于任务中心展示；不是对端私有信息。 */
  peer?: UserProfile | null;
}

export interface TaskEventDTO {
  id: string;
  taskId: string;
  type: string;
  actorUserId: string | null;
  detail: string | null;
  createdAt: string;
}

/** 普通消息与任务消息状态链；状态必须反映真实投递/审批/执行结果。 */
export type DeliveryState =
  | "accepted"
  | "queued"
  | "delivered_to_gateway"
  | "processing"
  | "awaiting_approval"
  | "completed"
  | "rejected"
  | "cancelled"
  | "expired"
  | "failed";

export interface NotificationDTO {
  id: string;
  type: string;
  title: string;
  body: string | null;
  resourceType: string | null;
  resourceId: string | null;
  readAt: string | null;
  createdAt: string;
}

export interface NotificationListDTO {
  items: NotificationDTO[];
  unreadCount: number;
}

/** 通知类别与静音类型；站内通知为首要渠道，其余渠道暂未开放。 */
export const NOTIFICATION_TYPES = [
  "friend_request",
  "friend_accepted",
  "friend_rejected",
  "task_approval_requested",
  "task_confirmation_requested",
  "task_approved",
  "task_rejected",
  "task_completed",
  "task_failed",
  "task_cancelled",
  "task_expired",
  "group_invited",
  "message_mention",
  "group_join_requested",
  "group_join_handled",
] as const;

export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

export interface NotificationPreferencesDTO {
  socialEnabled: boolean;
  tasksEnabled: boolean;
  mutedTypes: NotificationType[];
  channels: { inApp: boolean; desktop: boolean; email: boolean; push: boolean; webhook: boolean };
}

/** 用户级通知 Webhook 配置视图；签名密钥只在设置或轮换时返回一次。 */
export interface WebhookConfigDTO {
  url: string | null;
  enabled: boolean;
  hasSecret: boolean;
}

export interface WebhookUpdateResponse {
  config: WebhookConfigDTO;
  secret: string | null;
}

export interface AuditEventDTO {
  id: string;
  action: string;
  resourceType: string | null;
  resourceId: string | null;
  decision: string | null;
  detail: string | null;
  /** actor：本人发起；subject：他人发起但影响本人；admin：管理员全量审计视图。 */
  role: "actor" | "subject" | "admin";
  /** 仅管理员全量审计视图返回。 */
  actorUserId?: string | null;
  subjectUserId?: string | null;
  createdAt: string;
}

export type ExportJobKind = "personal" | "audit";
export type ExportJobStatus = "queued" | "processing" | "completed" | "failed";

/** 后台导出任务（个人数据 / 管理员审计 CSV）。 */
export interface ExportJobDTO {
  id: string;
  kind: ExportJobKind;
  status: ExportJobStatus;
  fileName: string | null;
  sizeBytes: number | null;
  rowCount: number | null;
  errorCode: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  expiresAt: string | null;
}

export interface ExportJobListDTO {
  items: ExportJobDTO[];
}

export interface RetentionRunResultDTO {
  auditRetentionDays: number | null;
  auditEventsDeleted: number;
  oauthStatesDeleted: number;
  oauthLoginCodesDeleted: number;
  uploadSessionsDeleted: number;
  exportJobsDeleted: number;
}

export interface AuditEventListDTO {
  items: AuditEventDTO[];
  nextBefore: string | null;
}

export interface AttachmentUploadSessionDTO {
  uploadId: string;
  chunkSize: number;
  chunkCount: number;
  expiresAt: string;
}

export interface SessionSummaryDTO {
  id: string;
  createdAt: string;
  expiresAt: string;
  current: boolean;
}

export interface MessageSearchResultDTO {
  id: string;
  conversationId: string;
  sequence: number;
  senderUserId: string;
  /** 发送者昵称/账号（群聊与搜索结果展示用）。 */
  senderNickname?: string | null;
  type: MessageType;
  body: string;
  createdAt: string;
  /** 私聊对端资料；群聊消息为 null。 */
  peer: UserProfile | null;
  conversationType: ConversationType;
  conversationTitle: string | null;
}

export type AgentProvider = string;

export interface ProviderMetadata {
  label: string;
  note: string;
  /** 是否由本地 Gateway 自动扫描本机命令行工具发现（类似 Orca 的本地 Agent 识别）。 */
  autoDetect?: boolean;
  /** 自动检测时查找的可执行文件名（展示用，实际扫描在 Gateway 中执行）。 */
  binaries?: string[];
}

/** 常见本地 Provider 标识；自定义标识不需要官方授权即可接入。 */
export const KNOWN_PROVIDER_METADATA: Record<string, ProviderMetadata> = {
  echo: {
    label: "Echo（演示）",
    note: "仅用于本地演示与测试，不是真实 Provider。",
  },
  claude_code: {
    label: "Claude Code",
    note: "自动检测本机 claude CLI；绑定后由 Gateway 以非交互模式调用。",
    autoDetect: true,
    binaries: ["claude"],
  },
  codex: {
    label: "Codex",
    note: "自动检测本机 codex CLI；绑定后由 Gateway 以非交互模式调用。",
    autoDetect: true,
    binaries: ["codex"],
  },
  opencode: {
    label: "OpenCode",
    note: "自动检测本机 opencode CLI；绑定后由 Gateway 以非交互模式调用。",
    autoDetect: true,
    binaries: ["opencode"],
  },
  gemini: {
    label: "Gemini CLI",
    note: "自动检测本机 gemini CLI；绑定后由 Gateway 以非交互模式调用。",
    autoDetect: true,
    binaries: ["gemini"],
  },
  cursor: {
    label: "Cursor",
    note: "识别本机 Cursor IDE 与 cursor-agent CLI；绑定后由 Gateway 以非交互模式调用 CLI。",
    autoDetect: true,
    binaries: ["cursor-agent"],
  },
  qwen: {
    label: "Qwen Code",
    note: "自动检测本机 qwen CLI；绑定后由 Gateway 以非交互模式调用。",
    autoDetect: true,
    binaries: ["qwen"],
  },
  aider: {
    label: "Aider",
    note: "自动检测本机 aider CLI；绑定后由 Gateway 以非交互模式调用。",
    autoDetect: true,
    binaries: ["aider"],
  },
  copilot: {
    label: "GitHub Copilot",
    note: "识别本机 Copilot CLI 与 VS Code Copilot Chat 扩展；CLI 可用时由 Gateway 以非交互模式调用。",
    autoDetect: true,
    binaries: ["copilot"],
  },
  goose: {
    label: "Goose",
    note: "自动检测本机 goose CLI；绑定后由 Gateway 以非交互模式调用。",
    autoDetect: true,
    binaries: ["goose"],
  },
  amp: {
    label: "Amp",
    note: "自动检测本机 amp CLI；绑定后由 Gateway 以非交互模式调用。",
    autoDetect: true,
    binaries: ["amp"],
  },
  droid: {
    label: "Droid",
    note: "自动检测本机 droid CLI；绑定后由 Gateway 以非交互模式调用。",
    autoDetect: true,
    binaries: ["droid"],
  },
  kiro: {
    label: "Kiro",
    note: "识别本机 Kiro IDE 与 kiro-cli；CLI 可用时由 Gateway 以非交互模式调用。",
    autoDetect: true,
    binaries: ["kiro-cli"],
  },
  crush: {
    label: "Crush",
    note: "自动检测本机 crush CLI；绑定后由 Gateway 以非交互模式调用。",
    autoDetect: true,
    binaries: ["crush"],
  },
  cline: {
    label: "Cline",
    note: "自动检测本机 cline CLI；绑定后由 Gateway 以非交互模式调用。",
    autoDetect: true,
    binaries: ["cline"],
  },
  codebuddy: {
    label: "CodeBuddy",
    note: "自动检测本机 codebuddy CLI；绑定后由 Gateway 以非交互模式调用。",
    autoDetect: true,
    binaries: ["codebuddy"],
  },
  workbuddy: {
    label: "WorkBuddy",
    note: "识别本机 WorkBuddy 桌面应用；通过本地 Gateway 使用用户显式配置的命令接入。",
    autoDetect: true,
  },
  claude_desktop: {
    label: "Claude",
    note: "识别本机 Claude 桌面应用（无头对话请使用 Claude Code CLI）。",
    autoDetect: true,
  },
  windsurf: {
    label: "Windsurf",
    note: "识别本机 Windsurf IDE。",
    autoDetect: true,
  },
  trae: {
    label: "Trae",
    note: "识别本机 Trae / Trae CN IDE。",
    autoDetect: true,
  },
  qoder: {
    label: "Qoder",
    note: "识别本机 Qoder IDE。",
    autoDetect: true,
  },
  antigravity: {
    label: "Antigravity",
    note: "识别本机 Antigravity IDE。",
    autoDetect: true,
  },
  zed: {
    label: "Zed",
    note: "识别本机 Zed 编辑器。",
    autoDetect: true,
  },
  warp: {
    label: "Warp",
    note: "识别本机 Warp 终端应用。",
    autoDetect: true,
  },
  kimi: {
    label: "Kimi",
    note: "识别本机 Kimi 桌面应用与 Kimi Code 扩展。",
    autoDetect: true,
  },
  continue: {
    label: "Continue",
    note: "识别 VS Code 系 IDE 中安装的 Continue 扩展。",
    autoDetect: true,
  },
  roo_code: {
    label: "Roo Code",
    note: "识别 VS Code 系 IDE 中安装的 Roo Code 扩展。",
    autoDetect: true,
  },
  kilo_code: {
    label: "Kilo Code",
    note: "识别 VS Code 系 IDE 中安装的 Kilo Code 扩展。",
    autoDetect: true,
  },
  orca: {
    label: "Orca",
    note: "识别本机 Orca 桌面应用。",
    autoDetect: true,
  },
};

const AGENT_PROVIDER_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function normalizeAgentProvider(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, "_");
}

export function isValidAgentProvider(value: string): boolean {
  return AGENT_PROVIDER_PATTERN.test(normalizeAgentProvider(value));
}

export type VisibilityScope = "everyone" | "friends" | "nobody";

/** 谁可以向我发送好友申请：所有人 / 需有共同好友 / 关闭。 */
export type FriendRequestPolicy = "everyone" | "mutual" | "nobody";

export interface UserProfile {
  id: string;
  handle: string;
  nickname: string;
  avatarUrl: string | null;
  bio: string | null;
  presenceVisibility: VisibilityScope;
}

export interface SelfProfile extends UserProfile {
  profileVisibility: VisibilityScope;
  friendRequestPolicy: FriendRequestPolicy;
  role: "user" | "admin";
  email?: string;
  createdAt: string;
}

export type ConversationType = "direct" | "group";

export type GroupMemberRole = "owner" | "member";

export interface ConversationMemberDTO {
  user: UserProfile;
  role: GroupMemberRole;
  joinedAt: string;
}

export interface ConversationSummary {
  id: string;
  type: ConversationType;
  /** 群聊标题；私聊为 null。 */
  title: string | null;
  /** 私聊对端资料；群聊为 null。 */
  peer: UserProfile | null;
  peerRemark?: string | null;
  peerPresence: "online" | "offline" | "unknown";
  lastMessageAt: string | null;
  lastMessagePreview: string | null;
  lastMessageSenderId: string | null;
  unreadCount: number;
  memberCount: number;
  ownerUserId: string | null;
  /** 群成员列表（含角色）；私聊返回双方成员。 */
  members: ConversationMemberDTO[];
  dissolvedAt?: string | null;
  /** 群公告；私聊或未设置时为 null。 */
  announcement?: string | null;
  announcementUpdatedAt?: string | null;
}

export interface GroupConversationCreateResponse {
  conversation: ConversationSummary;
}

/** 群聊邀请链接（仅群主可见完整 token）。 */
export interface GroupInviteDTO {
  id: string;
  token: string;
  expiresAt: string;
  createdAt: string;
  revokedAt: string | null;
}

/** 群聊入群申请。 */
export interface GroupJoinRequestDTO {
  id: string;
  conversationId: string;
  user: UserProfile;
  status: "pending" | "approved" | "rejected";
  createdAt: string;
}

/** 通过邀请链接加入群聊的结果：名额未满且群开启审批时返回 requested。 */
export interface GroupJoinResultDTO {
  outcome: "joined" | "requested";
  conversationId: string;
  conversationTitle: string | null;
}

export interface AttachmentDTO {
  id: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: string;
}

export interface MessageDTO {
  id: string;
  conversationId: string;
  sequence: number;
  senderUserId: string;
  senderHandle?: string | null;
  senderNickname?: string | null;
  recipientUserId: string | null;
  targetAgentId: string | null;
  targetAgentName: string | null;
  type: MessageType;
  body: string;
  deliveryState: DeliveryState;
  correlationId: string | null;
  createdAt: string;
  recalledAt?: string | null;
  /** 群消息中被 @ 的用户 id 列表；direct 消息为 null。 */
  mentions?: string[] | null;
  attachment?: AttachmentDTO | null;
  /** 一条消息可携带多个附件；attachment 保留为兼容字段，等于第一个附件。 */
  attachments?: AttachmentDTO[];
}

/** 已配置（MESH_OAUTH_PROVIDERS）的第三方登录身份 Provider；未配置时列表为空。 */
export interface OAuthProviderInfo {
  id: string;
  displayName: string;
  supportsBind: true;
  supportsLogin: true;
}

export interface OAuthStartResponse {
  authorizationUrl: string;
  expiresAt: string;
}

export interface OAuthIdentityDTO {
  id: string;
  provider: string;
  providerLabel: string;
  displayName: string | null;
  linkedAt: string;
}

export interface AgentSummary {
  id: string;
  displayName: string;
  provider: AgentProvider;
  status: "online" | "offline";
  isDefaultReceiver: boolean;
  deviceId: string | null;
  sharedWithViewer: boolean;
  approvalPolicy: TaskApprovalPolicy;
}

export interface DeviceSummary {
  id: string;
  name: string;
  platform: string;
  status: "active" | "revoked";
  lastSeenAt: string | null;
  agentCount: number;
  /** Gateway 当前是否保持 WebSocket 连接。 */
  connected: boolean;
}

/** 尚未归属任何用户的本地设备接入请求（Gateway 启动时自动创建，网页一键允许）。 */
export interface DeviceRequestDTO {
  id: string;
  deviceName: string;
  platform: string;
  requestedAt: string;
  expiresAt: string;
}

export interface DeviceRequestCreateResponse {
  requestId: string;
  pollToken: string;
  expiresAt: string;
}

export interface DeviceRequestPollResponse {
  status: "pending" | "approved" | "denied" | "expired";
  deviceId?: string;
  deviceToken?: string;
  name?: string;
}

/** Gateway 上报的本地已安装 Agent 应用（CLI、IDE、桌面应用或 IDE 扩展）。commandPath 仅服务端内部保存，不下发前端。 */
export interface DiscoveredAgentReport {
  key: string;
  label: string;
  commandPath: string;
  version?: string | null;
}

/** 下发给前端的识别结果：仅暴露名称与绑定状态，不包含安装路径等内部细节。 */
export interface DiscoveredAgentDTO {
  id: string;
  key: string;
  label: string;
  version: string | null;
  detectedAt: string;
  boundAgentId: string | null;
  boundAgentStatus: "online" | "offline" | null;
}

export interface DiscoveredDeviceDTO {
  id: string;
  name: string;
  platform: string;
  connected: boolean;
  agents: DiscoveredAgentDTO[];
}

export interface DiscoveredAgentsResponse {
  devices: DiscoveredDeviceDTO[];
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
  remark?: string | null;
  presence: "online" | "offline" | "unknown";
  conversationId: string | null;
}

/** WebSocket（浏览器客户端）事件 */
export type ClientEvent =
  | { kind: "conversation.message"; conversationId: string; message: MessageDTO }
  | { kind: "conversation.read"; conversationId: string; userId: string; lastReadSequence: number }
  | { kind: "conversation.updated"; conversationId: string }
  | { kind: "friend.updated" }
  | { kind: "friend.request.received"; request: FriendRequestDTO }
  | { kind: "agent.updated"; agentId: string }
  | { kind: "device.updated" }
  | { kind: "message.state"; messageId: string; conversationId: string; deliveryState: DeliveryState }
  | { kind: "message.updated"; conversationId: string; message: MessageDTO }
  | { kind: "task.received"; task: TaskDTO }
  | { kind: "task.updated"; taskId: string; status: TaskStatus }
  | { kind: "notifications.updated" };

/** WebSocket（Gateway）协议事件 */
export type GatewayOutboundEvent =
  | {
      kind: "ready";
      deviceId: string;
      pendingMessageIds: string[];
      pendingTaskIds?: string[];
      /** 该设备上已绑定且未删除的 Agent（Gateway 据此恢复在线状态并启用对应适配器）。 */
      agents?: Array<{ agentId: string; provider: string }>;
    }
  | { kind: "agent_assigned"; agentId: string; provider: string }
  | { kind: "agent_unassigned"; agentId: string }
  | { kind: "rescan_agents" }
  | { kind: "deliver"; messageId: string; conversationId: string; agentId: string; senderHandle: string; body: string; clientMessageId: string | null }
  | { kind: "deliver_task"; taskId: string; conversationId: string; agentId: string; goal: string; scope: TaskScope; expiresAt: string }
  | { kind: "cancel_task"; taskId: string }
  | { kind: "revoke" };

export type GatewayInboundEvent =
  | { kind: "heartbeat" }
  | { kind: "device_discovery"; agents: DiscoveredAgentReport[] }
  | { kind: "ack"; messageId: string; state: "delivered_to_gateway" | "processing" | "failed"; errorCode?: string }
  | { kind: "agent_reply"; messageId: string; conversationId: string; agentId: string; body: string }
  | { kind: "agent_status"; agentId: string; status: "online" | "offline" }
  | {
      kind: "task_update";
      taskId: string;
      agentId: string;
      state: "processing" | "completed" | "failed" | "cancelled";
      resultBody?: string;
      errorCode?: string;
    };
