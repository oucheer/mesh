import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowUp,
  Bot,
  Check,
  Crown,
  Download,
  FileText,
  Hash,
  ListTodo,
  LogOut,
  Megaphone,
  MessageSquare,
  Paperclip,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Send,
  Undo2,
  User,
  UserPlus,
  Users,
  X,
} from "lucide-react";
import {
  ALLOWED_ATTACHMENT_TYPES,
  ApiError,
  MAX_ATTACHMENT_BYTES,
  MAX_CHUNKED_ATTACHMENT_BYTES,
  api,
  apiBlob,
  get,
  post,
  uploadAttachmentAuto,
} from "../api";
import { StatusDot, stateText } from "./StatusDot";
import type {
  AgentSummary,
  AttachmentDTO,
  ConversationMemberDTO,
  ConversationSummary,
  FriendEntry,
  GroupConversationCreateResponse,
  GroupInviteDTO,
  GroupJoinRequestDTO,
  GroupJoinResultDTO,
  MessageDTO,
  MessageSearchResultDTO,
  MessagesResponse,
  SelfProfile,
  TaskDTO,
} from "../types";
import type { ClientEvent } from "@mesh/contracts";

type Props = {
  viewer: SelfProfile;
  incoming: ClientEvent | null;
  requestedConversationId: string | null;
  onConversationOpened: () => void;
};

const RECALL_WINDOW_MS = 2 * 60 * 1000;

const MENTION_TOKEN_PATTERN = /@([^\s@，。、;；!！?？）(（）]+)/g;

/** 群消息正文渲染：被 @ 的成员昵称高亮。 */
function renderMessageBody(message: MessageDTO, members: ConversationMemberDTO[]): React.ReactNode {
  const mentionedIds = message.mentions ?? [];
  if (!mentionedIds.length || !message.body.includes("@")) return message.body;
  const idByName = new Map(members.map((member) => [member.user.nickname, member.user.id] as const));
  const parts: React.ReactNode[] = [];
  let lastIndex = 0;
  for (const match of message.body.matchAll(MENTION_TOKEN_PATTERN)) {
    const index = match.index ?? 0;
    if (index > lastIndex) parts.push(message.body.slice(lastIndex, index));
    const userId = idByName.get(match[1]);
    if (userId && mentionedIds.includes(userId)) {
      parts.push(
        <span key={`mention-${index}`} className="mention">@{match[1]}</span>,
      );
    } else {
      parts.push(match[0]);
    }
    lastIndex = index + match[0].length;
  }
  if (lastIndex < message.body.length) parts.push(message.body.slice(lastIndex));
  return parts;
}

function dedupeMessages(list: MessageDTO[]): MessageDTO[] {
  const map = new Map(list.map((message) => [message.id, message]));
  return [...map.values()].sort((a, b) => a.sequence - b.sequence);
}

function messageTag(
  message: MessageDTO,
  mine: boolean,
  peerName: string,
  isGroup: boolean,
  senderName: string,
): string {
  if (message.type === "task_request") return mine ? "任务请求 · 我" : `${peerName} 的任务请求`;
  if (message.type === "task_update") return `任务状态 · ${message.targetAgentName ?? "Agent"}`;
  if (message.type === "agent_reply") return message.targetAgentName ?? "Agent";
  const who = mine ? "我" : isGroup ? senderName : peerName;
  if (message.type === "attachment") return `${who} 的附件`;
  return who;
}

function conversationName(conversation: ConversationSummary): string {
  if (conversation.type === "group") return conversation.title?.trim() || "群聊";
  return conversation.peerRemark ?? conversation.peer?.nickname ?? "会话";
}

function conversationSubtitle(conversation: ConversationSummary, viewerId: string): string {
  if (conversation.type === "group") {
    if (conversation.lastMessagePreview) {
      const sender =
        conversation.lastMessageSenderId && conversation.lastMessageSenderId !== viewerId
          ? conversation.members.find((member) => member.user.id === conversation.lastMessageSenderId)
              ?.user.nickname
          : conversation.lastMessageSenderId === viewerId
            ? "我"
            : null;
      return sender ? `${sender}：${conversation.lastMessagePreview}` : conversation.lastMessagePreview;
    }
    return `${conversation.memberCount} 人`;
  }
  return conversation.lastMessagePreview ?? conversation.peer?.handle ?? "";
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function AttachmentBlock({ attachment }: { attachment: AttachmentDTO }) {
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [blob, setBlob] = useState<Blob | null>(null);
  const [failed, setFailed] = useState(false);
  const isImage = attachment.mimeType.startsWith("image/");

  useEffect(() => {
    let active = true;
    let objectUrl: string | null = null;
    apiBlob(`/attachments/${attachment.id}`)
      .then(async (response) => {
        const data = await response.blob();
        if (!active) return;
        setBlob(data);
        if (isImage) {
          objectUrl = URL.createObjectURL(data);
          setPreviewUrl(objectUrl);
        }
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [attachment.id, isImage]);

  function download() {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = attachment.fileName;
    anchor.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="attachment-card">
      {isImage && previewUrl ? (
        <img className="attachment-preview" src={previewUrl} alt={attachment.fileName} />
      ) : (
        <span className="avatar"><FileText size={16} /></span>
      )}
      <div className="attachment-meta">
        <strong>{attachment.fileName}</strong>
        <small>{attachment.mimeType} · {formatBytes(attachment.sizeBytes)}</small>
        {failed ? <small className="error-text">附件已不可用</small> : null}
      </div>
      <button className="ghost small" type="button" onClick={download} disabled={!blob}>
        <Download size={14} /> 下载
      </button>
    </div>
  );
}

export function ChatPage({ viewer, incoming, requestedConversationId, onConversationOpened }: Props) {
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [messages, setMessages] = useState<MessageDTO[]>([]);
  const [nextBefore, setNextBefore] = useState<number | null>(null);
  const [sharedAgents, setSharedAgents] = useState<AgentSummary[]>([]);
  const [targetAgentId, setTargetAgentId] = useState("");
  const [mode, setMode] = useState<"text" | "task">("text");
  const [taskReadFiles, setTaskReadFiles] = useState(false);
  const [taskShell, setTaskShell] = useState(false);
  const [taskPaths, setTaskPaths] = useState("");
  const [taskTimeout, setTaskTimeout] = useState(120);
  const [pendingAttachments, setPendingAttachments] = useState<AttachmentDTO[]>([]);
  const [uploadingAttachment, setUploadingAttachment] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<MessageSearchResultDTO[]>([]);
  const [searching, setSearching] = useState(false);
  const [friends, setFriends] = useState<FriendEntry[]>([]);

  // 创建群聊
  const [createOpen, setCreateOpen] = useState(false);
  const [groupTitle, setGroupTitle] = useState("");
  const [selectedFriendIds, setSelectedFriendIds] = useState<string[]>([]);
  const [creatingGroup, setCreatingGroup] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  // 群成员管理面板
  const [groupPanelOpen, setGroupPanelOpen] = useState(false);
  const [renameDraft, setRenameDraft] = useState("");
  const [addMemberIds, setAddMemberIds] = useState<string[]>([]);
  const [groupBusy, setGroupBusy] = useState(false);
  const [groupError, setGroupError] = useState<string | null>(null);
  const [groupNotice, setGroupNotice] = useState<string | null>(null);
  const [joinRequests, setJoinRequests] = useState<GroupJoinRequestDTO[]>([]);
  const [invite, setInvite] = useState<GroupInviteDTO | null>(null);
  const [announcementDraft, setAnnouncementDraft] = useState("");
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);

  const bottomRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);

  const loadConversations = useCallback(async () => {
    try {
      const list = await get<ConversationSummary[]>("/conversations");
      setConversations(list);
      setSelectedId((current) =>
        current && !list.some((conversation) => conversation.id === current) ? null : current,
      );
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "会话加载失败");
    }
  }, []);

  const reloadLatestMessages = useCallback(async (conversationId: string) => {
    try {
      const result = await get<MessagesResponse>(`/conversations/${conversationId}/messages?limit=50`);
      setMessages(result.messages);
      setNextBefore(result.nextBefore);
    } catch {
      // 保留当前已显示的消息，等待下次事件刷新。
    }
  }, []);

  const openConversation = useCallback(async (conversationId: string) => {
    setSelectedId(conversationId);
    setGroupPanelOpen(false);
    setGroupError(null);
    setGroupNotice(null);
    setLoading(true);
    setError(null);
    try {
      const [result, agents] = await Promise.all([
        get<MessagesResponse>(`/conversations/${conversationId}/messages?limit=50`),
        get<AgentSummary[]>(`/conversations/${conversationId}/agents`),
      ]);
      setMessages(result.messages);
      setNextBefore(result.nextBefore);
      setSharedAgents(agents);
      setTargetAgentId("");
      const lastSequence = result.messages.at(-1)?.sequence;
      if (lastSequence) {
        await post(`/conversations/${conversationId}/read-receipts`, { lastReadSequence: lastSequence });
        await loadConversations();
      }
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "消息加载失败");
    } finally {
      setLoading(false);
    }
  }, [loadConversations]);

  useEffect(() => {
    void loadConversations();
    get<FriendEntry[]>("/friends")
      .then(setFriends)
      .catch(() => undefined);
    // 邀请链接深链：/?joinGroup=<token> 提交入群申请。
    const url = new URL(window.location.href);
    const joinToken = url.searchParams.get("joinGroup");
    if (joinToken) {
      window.history.replaceState(null, "", url.pathname);
      void (async () => {
        try {
          const result = await post<GroupJoinResultDTO>("/group-join", { token: joinToken });
          window.alert(
            result.outcome === "joined"
              ? `已加入群聊「${result.conversationTitle ?? "群聊"}」。`
              : "入群申请已提交，请等待群主审批。",
          );
          void loadConversations();
        } catch (caught) {
          window.alert(caught instanceof ApiError ? caught.message : "加入群聊失败");
        }
      })();
    }
  }, [loadConversations]);

  useEffect(() => {
    if (requestedConversationId) {
      void openConversation(requestedConversationId);
      onConversationOpened();
    }
  }, [requestedConversationId, openConversation, onConversationOpened]);

  useEffect(() => {
    const keyword = searchQuery.trim();
    if (!keyword) {
      setSearchResults([]);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const timer = setTimeout(() => {
      get<MessageSearchResultDTO[]>(`/messages/search?q=${encodeURIComponent(keyword)}`)
        .then((rows) => {
          if (!cancelled) setSearchResults(rows);
        })
        .catch((caught) => {
          if (!cancelled) setError(caught instanceof ApiError ? caught.message : "搜索失败");
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [searchQuery]);

  useEffect(() => {
    if (!incoming) return;
    if (incoming.kind === "conversation.message") {
      if (incoming.conversationId === selectedId) {
        setMessages((current) => dedupeMessages([...current, incoming.message]));
        bottomRef.current?.scrollIntoView({ behavior: "smooth" });
      }
      void loadConversations();
      return;
    }
    if (incoming.kind === "conversation.updated") {
      void loadConversations();
      if (incoming.conversationId === selectedId) {
        setGroupError(null);
      }
      return;
    }
    if (incoming.kind === "message.updated" && incoming.conversationId === selectedId) {
      setMessages((current) => dedupeMessages(
        current.map((message) => (message.id === incoming.message.id ? incoming.message : message)),
      ));
      return;
    }
    if (incoming.kind === "message.state" && incoming.conversationId === selectedId) {
      setMessages((current) => current.map((message) => (
        message.id === incoming.messageId ? { ...message, deliveryState: incoming.deliveryState } : message
      )));
      return;
    }
    if ((incoming.kind === "task.updated" || incoming.kind === "task.received") && selectedId) {
      void reloadLatestMessages(selectedId);
      void loadConversations();
      return;
    }
    if (incoming.kind === "friend.updated") {
      void loadConversations();
      get<FriendEntry[]>("/friends").then(setFriends).catch(() => undefined);
    }
    if (incoming.kind === "agent.updated" && selectedId) {
      void get<AgentSummary[]>(`/conversations/${selectedId}/agents`).then(setSharedAgents).catch(() => undefined);
    }
  }, [incoming, selectedId, loadConversations, reloadLatestMessages]);

  const selected = conversations.find((conversation) => conversation.id === selectedId);
  const isGroup = selected?.type === "group";

  useEffect(() => {
    if (isGroup && mode === "task") setMode("text");
  }, [isGroup, mode]);

  useEffect(() => {
    setRenameDraft(selected?.type === "group" ? selected.title ?? "" : "");
    setAddMemberIds([]);
    setAnnouncementDraft(selected?.type === "group" ? selected.announcement ?? "" : "");
    setInvite(null);
    setJoinRequests([]);
    setMentionQuery(null);
    // 仅在切换会话时同步草稿。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId]);

  async function send(event: React.FormEvent) {
    event.preventDefault();
    if (!selectedId) return;
    if (mode === "text" && !draft.trim() && pendingAttachments.length === 0) return;
    if (mode === "task" && !draft.trim()) return;
    const body = draft.trim();
    setError(null);
    if (mode === "task") {
      if (!targetAgentId) {
        setError("任务请求必须选择一个已授权的目标 Agent");
        return;
      }
      if ((taskReadFiles || taskShell) && taskTimeout < 5) {
        setError("超时时间至少 5 秒");
        return;
      }
      const tools: string[] = [];
      if (taskReadFiles) tools.push("read_files");
      if (taskShell) tools.push("shell");
      const allowedPaths = taskPaths.split(/[\n,，;；]+/).map((item) => item.trim()).filter(Boolean);
      setDraft("");
      try {
        const result = await post<{ task: TaskDTO; message: MessageDTO; duplicate: boolean }>("/tasks", {
          conversationId: selectedId,
          targetAgentId,
          goal: body,
          clientMessageId: crypto.randomUUID(),
          scope: { tools, allowedPaths, timeoutSeconds: Number(taskTimeout) || 120 },
        });
        setMessages((current) => dedupeMessages([...current, result.message]));
        await loadConversations();
        bottomRef.current?.scrollIntoView({ behavior: "smooth" });
      } catch (caught) {
        setError(caught instanceof ApiError ? caught.message : "任务请求发送失败");
        setDraft(body);
      }
      return;
    }
    setDraft("");
    const hasAttachments = pendingAttachments.length > 0;
    try {
      const result = await post<{ message: MessageDTO; duplicate: boolean }>(
        `/conversations/${selectedId}/messages`,
        {
          type: hasAttachments ? "attachment" : "text",
          body,
          clientMessageId: crypto.randomUUID(),
          ...(hasAttachments
            ? { attachmentIds: pendingAttachments.map((item) => item.id) }
            : targetAgentId ? { targetAgentId } : {}),
        },
      );
      setPendingAttachments([]);
      setMessages((current) => dedupeMessages([...current, result.message]));
      bottomRef.current?.scrollIntoView({ behavior: "smooth" });
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "消息发送失败");
      setDraft(body);
    }
  }

  async function chooseAttachments(files: File[]) {
    if (files.length === 0) return;
    setError(null);
    if (mode === "task") {
      setError("任务请求模式不支持附件，请切换到普通消息");
      return;
    }
    if (pendingAttachments.length + files.length > 5) {
      setError("每条消息最多携带 5 个附件");
      return;
    }
    for (const file of files) {
      if (file.size === 0) {
        setError(`文件 ${file.name} 不能为空`);
        return;
      }
      if (file.size > MAX_CHUNKED_ATTACHMENT_BYTES) {
        setError(`文件 ${file.name} 超过 20MB 上限`);
        return;
      }
      if (!ALLOWED_ATTACHMENT_TYPES.includes(file.type)) {
        setError(`文件 ${file.name} 类型不受支持，仅支持 PNG/JPEG/GIF/WebP/PDF/TXT`);
        return;
      }
    }
    setUploadingAttachment(true);
    try {
      const uploaded: AttachmentDTO[] = [];
      for (const [index, file] of files.entries()) {
        const prefix = files.length > 1 ? `(${index + 1}/${files.length}) ` : "";
        setUploadProgress(
          file.size > MAX_ATTACHMENT_BYTES ? `${prefix}正在分片上传 ${file.name}` : `${prefix}正在上传 ${file.name}`,
        );
        const attachment = await uploadAttachmentAuto(file, (percent) => {
          if (file.size > MAX_ATTACHMENT_BYTES) {
            setUploadProgress(`${prefix}正在分片上传 ${file.name}：${percent}%`);
          }
        });
        uploaded.push(attachment);
      }
      setPendingAttachments((current) => [...current, ...uploaded]);
      setTargetAgentId("");
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "附件上传失败");
    } finally {
      setUploadingAttachment(false);
      setUploadProgress(null);
    }
  }

  async function recall(messageId: string) {
    setError(null);
    try {
      const result = await post<{ message: MessageDTO }>(`/messages/${messageId}/recall`);
      setMessages((current) => dedupeMessages(
        current.map((message) => (message.id === messageId ? result.message : message)),
      ));
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "撤回失败");
    }
  }

  async function loadEarlier() {
    if (!selectedId || !nextBefore) return;
    try {
      const result = await get<MessagesResponse>(`/conversations/${selectedId}/messages?limit=50&before=${nextBefore}`);
      setMessages((current) => dedupeMessages([...result.messages, ...current]));
      setNextBefore(result.nextBefore);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "历史消息加载失败");
    }
  }

  function toggleGroupFriend(userId: string) {
    setSelectedFriendIds((current) =>
      current.includes(userId) ? current.filter((id) => id !== userId) : [...current, userId],
    );
  }

  async function createGroup() {
    if (selectedFriendIds.length === 0) {
      setCreateError("至少选择 1 位好友");
      return;
    }
    setCreatingGroup(true);
    setCreateError(null);
    try {
      const result = await post<GroupConversationCreateResponse>("/conversations/groups", {
        title: groupTitle.trim() || undefined,
        memberIds: selectedFriendIds,
      });
      setCreateOpen(false);
      setGroupTitle("");
      setSelectedFriendIds([]);
      await loadConversations();
      await openConversation(result.conversation.id);
    } catch (caught) {
      setCreateError(caught instanceof ApiError ? caught.message : "创建群聊失败");
    } finally {
      setCreatingGroup(false);
    }
  }

  async function renameGroup() {
    if (!selectedId) return;
    setGroupBusy(true);
    setGroupError(null);
    setGroupNotice(null);
    try {
      const result = await api<{ conversation: ConversationSummary }>(`/conversations/${selectedId}`, {
        method: "PATCH",
        body: JSON.stringify({ title: renameDraft }),
      });
      setConversations((current) => current.map((item) => (item.id === selectedId ? result.conversation : item)));
      setGroupNotice("群聊名称已更新。");
    } catch (caught) {
      setGroupError(caught instanceof ApiError ? caught.message : "修改群聊名称失败");
    } finally {
      setGroupBusy(false);
    }
  }

  async function addGroupMembers() {
    if (!selectedId || addMemberIds.length === 0) return;
    setGroupBusy(true);
    setGroupError(null);
    setGroupNotice(null);
    try {
      const result = await post<{ conversation: ConversationSummary }>(
        `/conversations/${selectedId}/members`,
        { userIds: addMemberIds },
      );
      setConversations((current) => current.map((item) => (item.id === selectedId ? result.conversation : item)));
      setAddMemberIds([]);
      setGroupNotice("已添加群成员。");
    } catch (caught) {
      setGroupError(caught instanceof ApiError ? caught.message : "添加群成员失败");
    } finally {
      setGroupBusy(false);
    }
  }

  async function removeGroupMember(userId: string, self: boolean) {
    if (!selectedId) return;
    if (self && !window.confirm(isGroup && selected?.ownerUserId === viewer.id
      ? "退出群聊后群主将自动转让给最早加入的成员，确定退出吗？"
      : "确定退出该群聊吗？")) return;
    if (!self && !window.confirm("确定将该成员移出群聊吗？")) return;
    setGroupBusy(true);
    setGroupError(null);
    setGroupNotice(null);
    try {
      await api<{ ok: boolean; dissolved: boolean }>(`/conversations/${selectedId}/members/${userId}`, {
        method: "DELETE",
      });
      if (self) {
        setGroupPanelOpen(false);
        setSelectedId(null);
        setMessages([]);
      }
      await loadConversations();
    } catch (caught) {
      setGroupError(caught instanceof ApiError ? caught.message : "操作失败");
    } finally {
      setGroupBusy(false);
    }
  }

  async function transferGroupOwner(userId: string) {
    if (!selectedId) return;
    if (!window.confirm("确定将群主转让给该成员吗？")) return;
    setGroupBusy(true);
    setGroupError(null);
    setGroupNotice(null);
    try {
      const result = await post<{ conversation: ConversationSummary }>(
        `/conversations/${selectedId}/transfer`,
        { userId },
      );
      setConversations((current) => current.map((item) => (item.id === selectedId ? result.conversation : item)));
      setGroupNotice("已转让群主。");
    } catch (caught) {
      setGroupError(caught instanceof ApiError ? caught.message : "转让群主失败");
    } finally {
      setGroupBusy(false);
    }
  }

  async function saveAnnouncement() {
    if (!selected) return;
    setGroupBusy(true);
    setGroupError(null);
    setGroupNotice(null);
    try {
      await api(`/conversations/${selected.id}`, {
        method: "PATCH",
        body: JSON.stringify({ announcement: announcementDraft }),
      });
      setGroupNotice("群公告已更新。");
      await loadConversations();
    } catch (caught) {
      setGroupError(caught instanceof ApiError ? caught.message : "公告保存失败");
    } finally {
      setGroupBusy(false);
    }
  }

  async function loadJoinRequests(conversationId: string) {
    try {
      const result = await get<{ requests: GroupJoinRequestDTO[] }>(
        `/conversations/${conversationId}/join-requests`,
      );
      setJoinRequests(result.requests);
    } catch {
      setJoinRequests([]);
    }
  }

  async function createInvite() {
    if (!selected) return;
    setGroupBusy(true);
    setGroupError(null);
    setGroupNotice(null);
    try {
      const result = await post<{ invite: GroupInviteDTO }>(`/conversations/${selected.id}/invites`, {});
      setInvite(result.invite);
      setGroupNotice("邀请链接已生成，复制后发给好友即可申请入群（7 天内有效）。");
    } catch (caught) {
      setGroupError(caught instanceof ApiError ? caught.message : "邀请链接生成失败");
    } finally {
      setGroupBusy(false);
    }
  }

  async function revokeInvite() {
    if (!selected || !invite) return;
    setGroupBusy(true);
    setGroupError(null);
    try {
      await api(`/conversations/${selected.id}/invites/${invite.id}`, { method: "DELETE" });
      setInvite(null);
      setGroupNotice("邀请链接已撤销。");
    } catch (caught) {
      setGroupError(caught instanceof ApiError ? caught.message : "邀请链接撤销失败");
    } finally {
      setGroupBusy(false);
    }
  }

  async function handleJoinRequest(requestId: string, decision: "approve" | "reject") {
    if (!selected) return;
    setGroupBusy(true);
    setGroupError(null);
    try {
      await post(`/conversations/${selected.id}/join-requests/${requestId}/${decision}`, {});
      setJoinRequests((current) => current.filter((item) => item.id !== requestId));
      setGroupNotice(decision === "approve" ? "已通过申请。" : "已拒绝申请。");
      await loadConversations();
    } catch (caught) {
      setGroupError(caught instanceof ApiError ? caught.message : "审批失败");
    } finally {
      setGroupBusy(false);
    }
  }

  const mentionCandidates = selected?.type === "group" && mentionQuery !== null
    ? selected.members
        .filter(
          (member) =>
            member.user.id !== viewer.id
            && (mentionQuery === "" || member.user.nickname.includes(mentionQuery)),
        )
        .slice(0, 8)
    : [];

  function pickMention(nickname: string) {
    const element = composerRef.current;
    const caret = element?.selectionStart ?? draft.length;
    const before = draft.slice(0, caret);
    const match = before.match(/@([^\s@]*)$/);
    const start = match ? caret - match[0].length : caret;
    const next = draft.slice(0, start) + `@${nickname} ` + draft.slice(caret);
    setDraft(next);
    setMentionQuery(null);
    requestAnimationFrame(() => {
      element?.focus();
      const position = start + nickname.length + 2;
      element?.setSelectionRange(position, position);
    });
  }

  const peerName = selected
    ? selected.type === "group"
      ? selected.title?.trim() || "群聊"
      : selected.peerRemark ?? selected.peer?.nickname ?? "会话"
    : "";
  const peerSubtitle = selected && selected.type === "direct"
    ? `${selected.peer?.handle ?? ""}${selected.peerRemark ? ` · 备注：${selected.peerRemark}` : ""}`
    : "";
  const targetAgent = sharedAgents.find((agent) => agent.id === targetAgentId);
  const isOwner = Boolean(selected?.type === "group" && selected.ownerUserId === viewer.id);
  const existingMemberIds = new Set((selected?.members ?? []).map((member) => member.user.id));
  const addableFriends = friends.filter((friend) => !existingMemberIds.has(friend.user.id));

  function memberLabel(member: ConversationMemberDTO): string {
    return member.user.nickname;
  }

  return (
    <div className="chat-layout">
      <aside className="list-panel">
        <header className="panel-header">
          <h2>会话</h2>
          <div className="panel-header-actions">
            <button
              className="icon"
              type="button"
              onClick={() => {
                setCreateOpen(true);
                setCreateError(null);
                get<FriendEntry[]>("/friends").then(setFriends).catch(() => undefined);
              }}
              aria-label="创建群聊"
              title="创建群聊"
            >
              <Plus size={16} />
            </button>
            <button className="icon" type="button" onClick={() => void loadConversations()} aria-label="刷新会话" title="刷新会话">
              <RefreshCw size={16} />
            </button>
          </div>
        </header>
        <div className="list-search">
          <Search size={14} />
          <input
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            placeholder="搜索聊天记录"
            aria-label="搜索聊天记录"
          />
        </div>
        <div className="scroll-list">
          {searchQuery.trim() ? (
            searching ? <p className="empty">正在搜索。</p> : searchResults.length === 0 ? <p className="empty">没有匹配的消息。</p> : searchResults.map((result) => {
              const title = result.conversationType === "group"
                ? result.conversationTitle ?? "群聊"
                : result.peer?.nickname ?? "会话";
              return (
                <button
                  key={result.id}
                  type="button"
                  className="list-item"
                  onClick={() => {
                    setSearchQuery("");
                    void openConversation(result.conversationId);
                  }}
                >
                  <span className={result.conversationType === "group" ? "avatar group" : "avatar"}>
                    {title.slice(0, 1)}
                  </span>
                  <span className="list-main">
                    <strong>
                      {title}
                      {result.conversationType === "group" && result.senderNickname ? ` · ${result.senderNickname}` : ""}
                    </strong>
                    <small>{result.body.slice(0, 60)}</small>
                  </span>
                  <small>{new Date(result.createdAt).toLocaleDateString()}</small>
                </button>
              );
            })
          ) : conversations.length === 0 ? <p className="empty">还没有会话。先添加好友，再开始聊天。</p> : conversations.map((conversation) => (
            <button
              key={conversation.id}
              type="button"
              className={conversation.id === selectedId ? "list-item active" : "list-item"}
              onClick={() => void openConversation(conversation.id)}
            >
              <span className={conversation.type === "group" ? "avatar group" : "avatar"}>
                {conversation.type === "group" ? (
                  <Hash size={15} />
                ) : (
                  conversationName(conversation).slice(0, 1)
                )}
              </span>
              <span className="list-main">
                <strong>
                  {conversationName(conversation)}
                  {conversation.type === "group" ? <span className="group-count">{conversation.memberCount}</span> : null}
                </strong>
                <small>{conversationSubtitle(conversation, viewer.id) || (conversation.type === "group" ? `${conversation.memberCount} 人` : "")}</small>
              </span>
              {conversation.unreadCount > 0 ? <span className="badge">{conversation.unreadCount}</span> : null}
            </button>
          ))}
        </div>
      </aside>

      <section className="chat-panel">
        {selected ? (
          <>
            <header className="chat-header">
              <span className={selected.type === "group" ? "avatar large group" : "avatar large"}>
                {selected.type === "group" ? <Hash size={18} /> : peerName.slice(0, 1)}
              </span>
              <div className="chat-header-main">
                <h2>{peerName}</h2>
                <small>
                  {selected.type === "group" ? (
                    <>
                      <Users size={12} /> 群聊 · {selected.memberCount} 人
                      {isOwner ? <span className="role-chip owner"><Crown size={11} /> 群主</span> : null}
                    </>
                  ) : (
                    <>
                      <StatusDot online={selected.peerPresence === "online"} /> {peerSubtitle}
                    </>
                  )}
                </small>
              </div>
              {selected.type === "group" ? (
                <button
                  type="button"
                  className={groupPanelOpen ? "ghost small header-action active" : "ghost small header-action"}
                  onClick={() => {
                    setGroupPanelOpen((open) => {
                      const next = !open;
                      if (next && isOwner && selected) {
                        void loadJoinRequests(selected.id);
                      }
                      return next;
                    });
                    setGroupError(null);
                    setGroupNotice(null);
                  }}
                >
                  <Users size={14} /> 成员管理
                </button>
              ) : null}
            </header>
            {selected.type === "group" && selected.announcement ? (
              <div className="announcement-banner">
                <Megaphone size={14} />
                <span>{selected.announcement}</span>
              </div>
            ) : null}
            {loading ? <p className="empty">正在加载消息。</p> : (
              <div className="messages">
                {nextBefore ? (
                  <button className="ghost small center" type="button" onClick={() => void loadEarlier()}>
                    <ArrowUp size={14} /> 更早消息
                  </button>
                ) : null}
                {messages.length === 0 ? <p className="empty">还没有消息。</p> : messages.map((message) => {
                  const mine = message.senderUserId === viewer.id;
                  const isTask = message.type === "task_request" || message.type === "task_update";
                  const recalled = Boolean(message.recalledAt);
                  const senderName =
                    message.senderNickname
                    ?? (selected.members.find((member) => member.user.id === message.senderUserId)?.user.nickname
                      ?? "成员");
                  const canRecall = mine && message.type === "text" && !recalled
                    && Date.now() - new Date(message.createdAt).getTime() <= RECALL_WINDOW_MS;
                  return (
                    <div key={message.id} className={mine ? "message-row mine" : "message-row"}>
                      {selected.type === "group" && !mine ? (
                        <span className="avatar message-avatar">{senderName.slice(0, 1)}</span>
                      ) : null}
                      <div className={`message-bubble${isTask ? " task-bubble" : ""}${recalled ? " recalled" : ""}`}>
                        <div className="message-meta">
                          {message.type === "agent_reply" ? <Bot size={13} /> : message.type === "task_request" || message.type === "task_update" ? <ListTodo size={13} /> : message.type === "attachment" ? <Paperclip size={13} /> : <User size={13} />}
                          {messageTag(message, mine, peerName, selected.type === "group", senderName)}
                        </div>
                        {(() => {
                          const messageAttachments = message.attachments
                            ?? (message.attachment ? [message.attachment] : []);
                          return messageAttachments.map((attachment) => (
                            <AttachmentBlock key={attachment.id} attachment={attachment} />
                          ));
                        })()}
                        {message.body || !(message.attachment || (message.attachments && message.attachments.length > 0)) ? <p>{renderMessageBody(message, selected.members)}</p> : null}
                        <small>
                          {new Date(message.createdAt).toLocaleTimeString()}
                          {mine || message.type === "task_request" ? ` · ${stateText(message.deliveryState)}` : ""}
                          {canRecall ? (
                            <button className="link-button" type="button" onClick={() => void recall(message.id)}>
                              <Undo2 size={12} /> 撤回
                            </button>
                          ) : null}
                        </small>
                      </div>
                    </div>
                  );
                })}
                <div ref={bottomRef} />
              </div>
            )}
            <form className="composer" onSubmit={send}>
              {selected.type === "group" ? (
                <div className="segmented composer-mode">
                  <button type="button" className="active">
                    <MessageSquare size={14} /> 群聊消息
                  </button>
                </div>
              ) : (
                <div className="segmented composer-mode">
                  <button type="button" className={mode === "text" ? "active" : ""} onClick={() => setMode("text")}>
                    <MessageSquare size={14} /> 普通消息
                  </button>
                  <button type="button" className={mode === "task" ? "active" : ""} onClick={() => { setMode("task"); setPendingAttachments([]); }}>
                    <ListTodo size={14} /> 任务请求
                  </button>
                </div>
              )}
              <label className="compact">
                接收端
                <select value={targetAgentId} onChange={(event) => setTargetAgentId(event.target.value)} disabled={pendingAttachments.length > 0}>
                  <option value="">{selected.type === "group" ? "群成员（不指定 Agent）" : "好友本人"}</option>
                  {sharedAgents.map((agent) => (
                    <option key={agent.id} value={agent.id}>
                      {agent.displayName} · {agent.status === "online" ? "在线" : "离线排队"}
                    </option>
                  ))}
                </select>
              </label>
              {targetAgent ? (
                <small className="target-note"><MessageSquare size={13} /> 目标：{targetAgent.displayName}</small>
              ) : null}
              {pendingAttachments.length > 0 ? (
                <div className="attachment-pending-list">
                  {pendingAttachments.map((attachment) => (
                    <div className="attachment-chip" key={attachment.id}>
                      <Paperclip size={14} />
                      <span>{attachment.fileName} · {formatBytes(attachment.sizeBytes)}</span>
                      <button
                        className="icon"
                        type="button"
                        onClick={() => setPendingAttachments((current) => current.filter((item) => item.id !== attachment.id))}
                        aria-label="移除附件"
                      >
                        <X size={14} />
                      </button>
                    </div>
                  ))}
                  <small>附件消息将发送到{selected.type === "group" ? "群聊" : "好友本人"}，共 {pendingAttachments.length} 个附件</small>
                </div>
              ) : null}
              {mode === "task" && selected.type === "direct" ? (
                <div className="task-scope">
                  <p className="warning-text">
                    {targetAgent
                      ? "任务请求会先进入等待审批状态，对方批准后才会投递给 Agent；批准前不会执行任何操作。"
                      : "任务请求必须选择已授权的目标 Agent（普通消息可发给好友本人）。"}
                  </p>
                  <div className="checkbox-row">
                    <label className="check-label">
                      <input type="checkbox" checked={taskReadFiles} onChange={(event) => setTaskReadFiles(event.target.checked)} />
                      读取指定路径文件（read_files）
                    </label>
                    <label className="check-label">
                      <input type="checkbox" checked={taskShell} onChange={(event) => setTaskShell(event.target.checked)} />
                      执行命令（shell）
                    </label>
                  </div>
                  {taskReadFiles || taskShell ? (
                    <div className="scope-inputs">
                      <label>
                        允许路径（逗号或换行分隔）
                        <input value={taskPaths} onChange={(event) => setTaskPaths(event.target.value)} placeholder="D:/notes, D:/projects/demo" />
                      </label>
                      <label>
                        超时（秒）
                        <input type="number" min={5} max={600} value={taskTimeout} onChange={(event) => setTaskTimeout(Number(event.target.value))} />
                      </label>
                    </div>
                  ) : null}
                </div>
              ) : null}
              {mentionCandidates.length > 0 ? (
                <div className="mention-picker" aria-label="选择要提及的成员">
                  {mentionCandidates.map((member) => (
                    <button
                      key={member.user.id}
                      type="button"
                      className="mention-option"
                      onMouseDown={(event) => {
                        // 用 mousedown 抢在 textarea 失焦前完成插入。
                        event.preventDefault();
                        pickMention(member.user.nickname);
                      }}
                    >
                      <span className="avatar small">{member.user.nickname.slice(0, 1)}</span>
                      {member.user.nickname}
                    </button>
                  ))}
                </div>
              ) : null}
              <textarea
                ref={composerRef}
                value={draft}
                onChange={(event) => {
                  setDraft(event.target.value);
                  if (selected.type === "group" && mode === "text" && !pendingAttachments.length) {
                    const caret = event.target.selectionStart ?? event.target.value.length;
                    const match = event.target.value.slice(0, caret).match(/@([^\s@]*)$/);
                    setMentionQuery(match ? match[1] : null);
                  } else {
                    setMentionQuery(null);
                  }
                }}
                placeholder={mode === "task"
                  ? targetAgent ? `描述要 ${targetAgent.displayName} 执行的任务目标` : "先选择目标 Agent"
                  : pendingAttachments.length > 0 ? "为附件添加说明（可选）" : targetAgent ? `发送给 ${targetAgent.displayName}` : selected.type === "group" ? "发送到群聊，输入 @ 可提及成员" : "发送给好友本人"}
                rows={2}
              />
              <div className="composer-tools">
                {mode === "text" ? (
                  <label className="ghost small file-button">
                    <Paperclip size={14} /> {uploadingAttachment ? uploadProgress ?? "上传中…" : "添加附件（可多选）"}
                    <input
                      type="file"
                      multiple
                      accept={ALLOWED_ATTACHMENT_TYPES.join(",")}
                      disabled={uploadingAttachment}
                      onChange={(event) => {
                        const files = Array.from(event.target.files ?? []);
                        event.target.value = "";
                        void chooseAttachments(files);
                      }}
                    />
                  </label>
                ) : null}
                <small className="muted">支持 PNG/JPEG/GIF/WebP/PDF/TXT，每条消息最多 5 个；单个 ≤5MB，5–20MB 自动分片上传</small>
              </div>
              {error ? <p className="error-text">{error}</p> : null}
              <button
                className="primary"
                type="submit"
                disabled={uploadingAttachment || (mode === "task" ? !draft.trim() || !targetAgentId : (!draft.trim() && pendingAttachments.length === 0))}
              >
                {mode === "task" ? <ListTodo size={16} /> : pendingAttachments.length > 0 ? <Paperclip size={16} /> : <Send size={16} />}
                {mode === "task" ? "发送任务请求" : pendingAttachments.length > 0 ? "发送附件" : "发送"}
              </button>
            </form>

            {selected.type === "group" && groupPanelOpen ? (
              <aside className="group-panel" aria-label="群成员管理">
                <header className="group-panel-header">
                  <div>
                    <h3>群成员</h3>
                    <small>{selected.memberCount} 人 · 群主 {selected.ownerUserId === viewer.id ? "（你）" : selected.members.find((m) => m.user.id === selected.ownerUserId)?.user.nickname ?? "—"}</small>
                  </div>
                  <button className="icon" type="button" onClick={() => setGroupPanelOpen(false)} aria-label="关闭成员管理">
                    <X size={16} />
                  </button>
                </header>
                <div className="group-panel-body">
                  {isOwner ? (
                    <div className="group-section">
                      <label className="group-field">
                        群聊名称
                        <div className="group-inline">
                          <input
                            value={renameDraft}
                            maxLength={50}
                            onChange={(event) => setRenameDraft(event.target.value)}
                            placeholder="群聊名称"
                          />
                          <button
                            className="ghost small"
                            type="button"
                            disabled={groupBusy || !renameDraft.trim()}
                            onClick={() => void renameGroup()}
                          >
                            <Pencil size={13} /> 保存
                          </button>
                        </div>
                      </label>
                    </div>
                  ) : null}

                  {isOwner ? (
                    <div className="group-section">
                      <label className="group-field">
                        群公告
                        <textarea
                          value={announcementDraft}
                          maxLength={500}
                          rows={3}
                          onChange={(event) => setAnnouncementDraft(event.target.value)}
                          placeholder="设置群公告，全员可见（留空即清除）"
                        />
                        <div className="group-inline">
                          <button
                            className="ghost small"
                            type="button"
                            disabled={groupBusy}
                            onClick={() => void saveAnnouncement()}
                          >
                            <Megaphone size={13} /> {announcementDraft.trim() ? "保存公告" : "清除公告"}
                          </button>
                        </div>
                      </label>
                    </div>
                  ) : null}

                  <div className="group-section">
                    <span className="group-section-label">成员列表</span>
                    <div className="group-member-list">
                      {selected.members.map((member) => (
                        <div className="group-member-row" key={member.user.id}>
                          <span className="avatar small">{memberLabel(member).slice(0, 1)}</span>
                          <div className="group-member-meta">
                            <strong>
                              {member.user.nickname}
                              {member.user.id === viewer.id ? "（我）" : ""}
                            </strong>
                            <small>
                              @{member.user.handle}
                              {member.role === "owner" ? (
                                <span className="role-chip owner"><Crown size={11} /> 群主</span>
                              ) : (
                                <span className="role-chip">成员</span>
                              )}
                            </small>
                          </div>
                          {member.role !== "owner" ? (
                            <div className="group-member-actions">
                              {isOwner ? (
                                <>
                                  <button
                                    className="ghost small"
                                    type="button"
                                    disabled={groupBusy}
                                    title="转让群主"
                                    onClick={() => void transferGroupOwner(member.user.id)}
                                  >
                                    <Crown size={13} />
                                  </button>
                                  <button
                                    className="danger small"
                                    type="button"
                                    disabled={groupBusy}
                                    title="移出群聊"
                                    onClick={() => void removeGroupMember(member.user.id, false)}
                                  >
                                    <X size={13} />
                                  </button>
                                </>
                              ) : member.user.id === viewer.id ? (
                                <button
                                  className="ghost small"
                                  type="button"
                                  disabled={groupBusy}
                                  onClick={() => void removeGroupMember(member.user.id, true)}
                                >
                                  <LogOut size={13} /> 退群
                                </button>
                              ) : null}
                            </div>
                          ) : member.user.id === viewer.id ? (
                            <button
                              className="ghost small"
                              type="button"
                              disabled={groupBusy}
                              onClick={() => void removeGroupMember(member.user.id, true)}
                            >
                              <LogOut size={13} /> 退群
                            </button>
                          ) : null}
                        </div>
                      ))}
                    </div>
                    {!isOwner ? (
                      <small className="muted">仅群主可以修改群聊名称、添加/移除成员或转让群主。</small>
                    ) : null}
                  </div>

                  {isOwner ? (
                    <div className="group-section">
                      <span className="group-section-label">添加好友进群</span>
                      {addableFriends.length === 0 ? (
                        <small className="muted">没有可邀请的好友（已是群成员）。</small>
                      ) : (
                        <>
                          <div className="group-add-list">
                            {addableFriends.map((friend) => {
                              const checked = addMemberIds.includes(friend.user.id);
                              return (
                                <label key={friend.user.id} className={checked ? "group-add-item checked" : "group-add-item"}>
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    onChange={() =>
                                      setAddMemberIds((current) =>
                                        current.includes(friend.user.id)
                                          ? current.filter((id) => id !== friend.user.id)
                                          : [...current, friend.user.id],
                                      )
                                    }
                                  />
                                  <span className="avatar small">{friend.user.nickname.slice(0, 1)}</span>
                                  <span>
                                    <strong>{friend.user.nickname}</strong>
                                    <small>@{friend.user.handle}</small>
                                  </span>
                                </label>
                              );
                            })}
                          </div>
                          <button
                            className="primary small"
                            type="button"
                            disabled={groupBusy || addMemberIds.length === 0}
                            onClick={() => void addGroupMembers()}
                          >
                            <UserPlus size={14} /> 添加所选（{addMemberIds.length}）
                          </button>
                        </>
                      )}
                    </div>
                  ) : null}

                  {isOwner ? (
                    <>
                      <div className="group-section">
                        <span className="group-section-label">入群申请{joinRequests.length ? `（${joinRequests.length}）` : ""}</span>
                        {joinRequests.length === 0 ? (
                          <small className="muted">暂无待审批申请。</small>
                        ) : (
                          <div className="group-member-list">
                            {joinRequests.map((item) => (
                              <div className="group-member-row" key={item.id}>
                                <span className="avatar small">{item.user.nickname.slice(0, 1)}</span>
                                <div className="group-member-meta">
                                  <strong>{item.user.nickname}</strong>
                                  <small>@{item.user.handle}</small>
                                </div>
                                <div className="group-member-actions">
                                  <button
                                    className="primary small"
                                    type="button"
                                    disabled={groupBusy}
                                    onClick={() => void handleJoinRequest(item.id, "approve")}
                                  >
                                    <Check size={13} /> 通过
                                  </button>
                                  <button
                                    className="ghost small"
                                    type="button"
                                    disabled={groupBusy}
                                    onClick={() => void handleJoinRequest(item.id, "reject")}
                                  >
                                    <X size={13} /> 拒绝
                                  </button>
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>

                      <div className="group-section">
                        <span className="group-section-label">邀请链接</span>
                        {invite ? (
                          <>
                            <div className="invite-box">
                              <code>{`${window.location.origin}/?joinGroup=${invite.token}`}</code>
                              <button
                                className="ghost small"
                                type="button"
                                onClick={() => {
                                  void navigator.clipboard
                                    .writeText(`${window.location.origin}/?joinGroup=${invite.token}`)
                                    .then(() => setGroupNotice("邀请链接已复制。"))
                                    .catch(() => undefined);
                                }}
                              >
                                复制
                              </button>
                            </div>
                            <small className="muted">有效期至 {new Date(invite.expiresAt).toLocaleString()}；好友凭链接申请加入，由你审批。</small>
                            <button
                              className="danger small"
                              type="button"
                              disabled={groupBusy}
                              onClick={() => void revokeInvite()}
                            >
                              <X size={13} /> 撤销链接
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              className="ghost small"
                              type="button"
                              disabled={groupBusy}
                              onClick={() => void createInvite()}
                            >
                              生成邀请链接
                            </button>
                            <small className="muted">非好友可通过链接申请入群；链接 7 天有效，可随时撤销。</small>
                          </>
                        )}
                      </div>
                    </>
                  ) : null}

                  {groupError ? <p className="error-text">{groupError}</p> : null}
                  {groupNotice ? <p className="success-text">{groupNotice}</p> : null}

                  <div className="group-section">
                    <button
                      className="danger small"
                      type="button"
                      disabled={groupBusy}
                      onClick={() => void removeGroupMember(viewer.id, true)}
                    >
                      <LogOut size={14} /> 退出群聊
                    </button>
                    <small className="muted">
                      {isOwner ? "群主退出时自动转让给最早加入的成员；最后一人退出则群聊解散。" : "退出后不再接收该群消息。"}
                    </small>
                  </div>
                </div>
              </aside>
            ) : null}
          </>
        ) : (
          <div className="empty-state">
            <MessageSquare size={28} />
            <p>选择左侧会话，或从好友列表发起聊天，也可以点击左上角 + 创建群聊。</p>
          </div>
        )}
      </section>

      {createOpen ? (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="创建群聊" onClick={() => !creatingGroup && setCreateOpen(false)}>
          <div className="modal-panel group-create-panel" onClick={(event) => event.stopPropagation()}>
            <header className="modal-header">
              <div>
                <h3>创建群聊</h3>
                <small>只能邀请好友；群成员最多 50 人</small>
              </div>
              <button className="icon" type="button" onClick={() => setCreateOpen(false)} aria-label="关闭">
                <X size={16} />
              </button>
            </header>
            <label className="group-field">
              群聊名称（可选）
              <input
                value={groupTitle}
                maxLength={50}
                onChange={(event) => setGroupTitle(event.target.value)}
                placeholder="不填写将使用成员昵称生成"
              />
            </label>
            <span className="group-section-label">选择好友（{selectedFriendIds.length}）</span>
            <div className="group-add-list modal-friend-list">
              {friends.length === 0 ? (
                <p className="empty">还没有好友，先去“好友”页添加好友。</p>
              ) : friends.map((friend) => {
                const checked = selectedFriendIds.includes(friend.user.id);
                return (
                  <button
                    key={friend.user.id}
                    type="button"
                    className={checked ? "group-add-item checked" : "group-add-item"}
                    onClick={() => toggleGroupFriend(friend.user.id)}
                  >
                    <span className={checked ? "check-dot checked" : "check-dot"}>
                      {checked ? <Check size={12} /> : null}
                    </span>
                    <span className="avatar small">{friend.user.nickname.slice(0, 1)}</span>
                    <span>
                      <strong>{friend.user.nickname}</strong>
                      <small>@{friend.user.handle}</small>
                    </span>
                  </button>
                );
              })}
            </div>
            {createError ? <p className="error-text">{createError}</p> : null}
            <div className="modal-actions">
              <button className="ghost" type="button" disabled={creatingGroup} onClick={() => setCreateOpen(false)}>
                取消
              </button>
              <button
                className="primary"
                type="button"
                disabled={creatingGroup || selectedFriendIds.length === 0}
                onClick={() => void createGroup()}
              >
                <Users size={15} /> {creatingGroup ? "创建中…" : "创建群聊"}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
