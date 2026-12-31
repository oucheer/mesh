import type {
  AgentSummary,
  AttachmentDTO,
  AttachmentUploadSessionDTO,
  AuditEventDTO,
  AuditEventListDTO,
  ConversationMemberDTO,
  ConversationSummary,
  ConversationType,
  DeviceRequestDTO,
  DeviceSummary,
  DiscoveredAgentDTO,
  DiscoveredAgentReport,
  DiscoveredAgentsResponse,
  DiscoveredDeviceDTO,
  FriendEntry,
  FriendRequestDTO,
  FriendRequestPolicy,
  GroupConversationCreateResponse,
  GroupInviteDTO,
  GroupJoinRequestDTO,
  GroupJoinResultDTO,
  GroupMemberRole,
  ExportJobDTO,
  ExportJobKind,
  ExportJobListDTO,
  ExportJobStatus,
  MessageDTO,
  MessageSearchResultDTO,
  NotificationDTO,
  NotificationListDTO,
  NotificationPreferencesDTO,
  NotificationType,
  OAuthIdentityDTO,
  OAuthProviderInfo,
  OAuthStartResponse,
  RetentionRunResultDTO,
  SessionSummaryDTO,
  TaskApprovalDTO,
  TaskApprovalPolicy,
  TaskArtifactDTO,
  TaskDTO,
  TaskEventDTO,
  TaskScope,
  TaskStatus,
  UserProfile,
  WebhookConfigDTO,
  WebhookUpdateResponse,
} from "@mesh/contracts";

export type SelfProfile = {
  id: string;
  handle: string;
  nickname: string;
  avatarUrl: string | null;
  bio: string | null;
  profileVisibility: "everyone" | "friends" | "nobody";
  presenceVisibility: "everyone" | "friends" | "nobody";
  friendRequestPolicy: FriendRequestPolicy;
  role: "user" | "admin";
  createdAt: string;
};

export type PublicProfile = UserProfile & { online?: boolean };

export type {
  AgentSummary,
  AttachmentDTO,
  AttachmentUploadSessionDTO,
  AuditEventDTO,
  AuditEventListDTO,
  ConversationMemberDTO,
  ConversationSummary,
  ConversationType,
  DeviceRequestDTO,
  DeviceSummary,
  DiscoveredAgentDTO,
  DiscoveredAgentReport,
  DiscoveredAgentsResponse,
  DiscoveredDeviceDTO,
  FriendEntry,
  FriendRequestDTO,
  FriendRequestPolicy,
  GroupConversationCreateResponse,
  GroupInviteDTO,
  GroupJoinRequestDTO,
  GroupJoinResultDTO,
  GroupMemberRole,
  ExportJobDTO,
  ExportJobKind,
  ExportJobListDTO,
  ExportJobStatus,
  MessageDTO,
  MessageSearchResultDTO,
  NotificationDTO,
  NotificationListDTO,
  NotificationPreferencesDTO,
  NotificationType,
  OAuthIdentityDTO,
  OAuthProviderInfo,
  OAuthStartResponse,
  RetentionRunResultDTO,
  SessionSummaryDTO,
  TaskApprovalDTO,
  TaskApprovalPolicy,
  TaskArtifactDTO,
  TaskDTO,
  TaskEventDTO,
  TaskScope,
  TaskStatus,
  UserProfile,
  WebhookConfigDTO,
  WebhookUpdateResponse,
};

export type TaskDetailResponse = {
  task: TaskDTO;
  events: TaskEventDTO[];
};

export type MessagesResponse = {
  messages: MessageDTO[];
  hasMore: boolean;
  nextBefore: number | null;
  nextAfter: number | null;
};

export type AgentPermissionSummary = {
  id: string;
  grantee: UserProfile;
  allowedTypes: string[];
  revokedAt: string | null;
  createdAt: string;
};
