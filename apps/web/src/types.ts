import type {
  AgentSummary,
  ConversationSummary,
  DeviceSummary,
  FriendEntry,
  FriendRequestDTO,
  MessageDTO,
  UserProfile,
} from "@mesh/contracts";

export type SelfProfile = {
  id: string;
  handle: string;
  nickname: string;
  avatarUrl: string | null;
  bio: string | null;
  profileVisibility: "everyone" | "friends" | "nobody";
  presenceVisibility: "everyone" | "friends" | "nobody";
  createdAt: string;
};

export type PublicProfile = UserProfile & { online?: boolean };

export type {
  AgentSummary,
  ConversationSummary,
  DeviceSummary,
  FriendEntry,
  FriendRequestDTO,
  MessageDTO,
  UserProfile,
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
