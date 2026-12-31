# ADR-016：群聊（Phase 3，默认产品规则）

日期：2026-12-31
状态：已实现

## 背景

`docs/16-MVP范围与产品路线图.md` 将群聊归入 Phase 3；此前因多成员产品规则未确认（见 `docs/18-待确认事项与默认假设.md` 第 7 条）而搁置。现有会话、消息、附件、实时事件、未读/已读与搜索均按「一对一会话（`conversations.type = "direct"`，恰好两名成员）」假设实现：`getMembership` 只接受 direct、`getMessagePeerId` 取唯一对端、消息发送只向对端广播、附件下载按好友/拉黑校验、搜索只查 direct 会话。

用户要求继续按计划推进，本轮在**不等待产品细则确认**的前提下，采用一组保守的默认规则落地可用群聊，并把规则写进本文档与需求追踪矩阵，后续产品确认后只需调整常量/校验即可。

## 默认产品规则（待产品确认项）

| 主题 | 本轮默认规则 |
|---|---|
| 创建群聊 | 任意已登录用户可建群；只能邀请**自己的好友**；至少邀请 1 位好友，群成员上限 **50 人**（含群主） |
| 成员来源 | 建群与后续加人均由群主发起；被邀请人无需同意即入群，收到 `group_invited` 站内通知 |
| 拉黑关系 | 建群/加人时，邀请人与被邀请人、被邀请人与现有成员之间如存在任意方向拉黑则拒绝（403 `USER_BLOCKED`）；群聊建立后，群内消息不因成员间拉黑而阻断（拉黑仅作用于好友申请、私聊、建群、加人） |
| 群聊标题 | 1–50 字符；创建时可选，未填写则取前 3 位被邀请人昵称拼接（超过 3 位追加「等N人」）；仅群主可修改 |
| 角色与权限 | `owner`（群主）/ `member`（成员）。群主可改名、加人、移除成员、转让群主；成员仅可发言、查看历史、退群 |
| 退群与转让 | 任意成员可退群。群主退群时自动转让给**最早加入**（`joined_at` 最小）的剩余成员；最后一人退群则群聊**解散**（`dissolved_at`），解散后成员无法再读写、会话从列表消失，历史数据保留 |
| 移除成员 | 群主可移除成员（不能移除群主自身，需走退群/转让）；被移除成员立即失去消息、附件、搜索与实时事件访问 |
| 群消息 | 支持文本与多附件消息；消息 `recipientUserId = null`；向所有当前成员实时广播（`conversation.message` / `conversation.read` / `message.state`） |
| 未读与已读 | 沿用 `conversation_members.last_read_sequence`；未读数为 `sequence > last_read_sequence` 且非本人发送的消息数；已读回执向其他成员广播 |
| 消息搜索与撤回 | 搜索覆盖本人所在的 direct 与 group 会话，结果带 `conversationType` / `conversationTitle` / `senderNickname`；撤回仍限本人 2 分钟内的文本消息，群聊同样生效 |
| 附件 | 群成员可上传并在群内发送附件；**当前群成员**可下载群内历史附件，非成员 404；退群/被移除后不可再下载（不再要求好友关系或未拉黑，仅适用于群聊） |
| 群内 Agent 对话 | 目标 Agent 必须属于当前群成员。成员可向**自己的** Agent 发消息（无需分享）；向其他成员的 Agent 发消息要求对方已把该 Agent 分享给自己且授予 `text` 能力；Agent 回复（Echo 或 Gateway 回传）向全体成员广播 |
| 群内任务请求 | **本轮不支持**（`POST /v1/tasks` 与重试在群聊返回 400 `MESSAGE_TYPE_NOT_ALLOWED`）。群任务的发起人/审批人/产物可见范围需产品确认后再设计 |
| 群聊实时通知 | 会话创建/改名/成员变动/转让/解散向受影响成员广播 `conversation.updated` |

## 数据模型（迁移 `000_v7`）

- `conversations` 新增 `title TEXT`、`owner_user_id TEXT`、`dissolved_at DATETIME`；新增 `conversations_type_idx`。
- `conversation_members` 新增 `role TEXT NOT NULL DEFAULT 'member'`、`joined_at DATETIME`（SQLite 的 `ALTER TABLE ADD COLUMN` 不支持非常量默认值，迁移中先加可空列再回填 `CURRENT_TIMESTAMP`；新建成员由 Prisma 写入当前时间）；新增 `conversation_members_conversation_id_role_idx`。
- `direct` 会话行为保持不变（`title`/`owner_user_id`/`dissolved_at` 为空，成员 `role = member`）。

## API 变更

| 方法与路径 | 说明 |
|---|---|
| `POST /v1/conversations/groups` | 创建群聊 `{ title?, memberIds }`；返回 `{ conversation }`；限流 20 次/分钟；审计 `group.create`；向被邀请人写 `group_invited` 通知并广播 `conversation.updated` |
| `PATCH /v1/conversations/:id` | 重命名群聊（仅群主）；审计 `group.update` |
| `POST /v1/conversations/:id/members` | 添加群成员 `{ userIds }`（仅群主）；校验好友/拉黑/上限；通知并审计 `group.member.add` |
| `DELETE /v1/conversations/:id/members/:userId` | 群主移除成员 / 任意成员退群（`userId = 自己`）；群主退群自动转让（`newOwnerUserId`）或最后一人退群解散（`dissolved`）；审计 `group.member.remove` / `group.dissolve` |
| `POST /v1/conversations/:id/transfer` | 转让群主 `{ userId }`（仅群主）；审计 `group.transfer` |
| `GET /v1/conversations` | 返回 direct 与未解散的 group；`ConversationSummary` 新增 `type/title/lastMessageSenderId/memberCount/ownerUserId/members[]`，`peer` 对群聊为 `null` |
| `GET /v1/conversations/:id/agents` | 私聊保持原逻辑；群聊返回群成员中自己拥有的 Agent 以及已分享给自己且授予 `text` 能力的 Agent |
| `POST /v1/conversations/:id/messages` | 群聊支持文本/附件；`recipientUserId = null`；校验成员身份与群内目标 Agent；附件消息不可指定 Agent；向所有成员广播 |
| `POST /v1/conversations/:id/read-receipts` | 群聊向除本人外的所有成员广播 `conversation.read` |
| `GET /v1/messages/search` | 覆盖群聊；`MessageSearchResultDTO` 新增 `senderNickname`、`conversationType`、`conversationTitle`，`peer` 在群聊结果为 `null` |
| `POST /v1/messages/:id/recall` | 移除仅限 direct 的限制；解散群聊消息不可撤回（按会话不存在 404） |
| `GET /v1/attachments/:id` | 群聊附件仅校验当前成员身份；direct 附件保留好友/拉黑校验 |
| `GET /v1/me/export` | 个人导出包含本人所在的群聊（`type/title/ownerUserId` 与成员、消息，排除已解散群聊） |
| `POST /v1/tasks`、`POST /v1/tasks/:id/retry` | 群聊会话明确返回 400 `MESSAGE_TYPE_NOT_ALLOWED` |

契约 `@mesh/contracts` 新增：`ConversationType`、`GroupMemberRole`、`ConversationMemberDTO`、`GroupConversationCreateResponse`，`MessageDTO` 新增可选 `senderHandle` / `senderNickname`，`MessageSearchResultDTO` 字段调整，`ClientEvent` 新增 `conversation.updated`，`NOTIFICATION_TYPES` 新增 `group_invited`。

## 安全与不变量

- **成员隔离**：所有群聊读写（消息列表/发送、已读回执、Agent 列表、改名、加人/移除/转让、附件下载、撤回）均先校验调用者是当前成员；非成员统一 404 `CONVERSATION_NOT_FOUND`（不泄露群是否存在）。
- **角色约束**：改名/加人/移除/转让要求 `role = owner`，否则 403 `PERMISSION_DENIED`；不能移除群主。
- **解散后不可访问**：`dissolvedAt` 非空的会话对所有读写入口返回 404，且不出现在会话列表与个人导出中（数据库行保留用于审计与历史追溯）。
- **邀请边界**：仅可邀请自己的好友，且与邀请人及现有成员无拉黑关系；被邀请用户必须 `status = active` 且未注销，否则 404 `USER_NOT_FOUND`。
- **Agent 边界**：群内只能触达群成员拥有的 Agent；他人 Agent 必须有未撤销的 `agent_permissions` 且包含 `text`。
- **附件边界**：退群/被移除成员失去附件下载能力（按当前成员集合判定）。
- **审计**：`group.create` / `group.update` / `group.member.add` / `group.member.remove` / `group.dissolve` / `group.transfer` 均写入 `audit_events`，`message.send` 在群聊消息 `detail` 中标记 `group`。
- **实时事件**：`conversation.message`、`conversation.read`、`message.state`、`conversation.updated` 仅发给当前成员（以及消息发送者本人），不会泄露给非成员。

## 兼容性说明

- `ConversationSummary.peer` 变为可空（群聊为 `null`），Web 端（ChatPage / 搜索）已同步适配；旧的 private-chat 前端代码若读取 `peer` 需判空。
- `MessageSearchResultDTO.peer` 同样可空，新增 `conversationType`、`conversationTitle`。
- 新增通知类型 `group_invited` 归类为社交通知（受 `socialEnabled` 与 `mutedTypes` 过滤），设置页标签已补充。

## 验证

- 新增 `apps/api/tests/group-chat.test.ts`（5 个用例，TC-041 ~ TC-045）：
  - TC-041 创建群聊校验（非好友 403、含自己/空/重复/超长标题 400、默认标题、成员角色、邀请通知、`group.create` 审计、个人导出包含群聊）。
  - TC-042 群消息广播与未读/已读、非成员读写 404、列表不可见。
  - TC-043 成员管理权限（成员改名/加人/移除 403）、改名、添加/重复添加/加非好友、移除后失去访问、转让、群主退群自动转让、最后一人退群解散、相关审计。
  - TC-044 群内 Agent：自己的 Echo Agent 直接回复且全员可见、他人 Agent 未分享 403、分享后可发、非成员的 Agent 404、群内任务请求 400 `MESSAGE_TYPE_NOT_ALLOWED`。
  - TC-045 群附件成员可下载/非成员 404、群消息搜索命中带群信息且非成员搜不到、群消息撤回权限。
- 回归：`pnpm --filter @mesh/api test`、`pnpm -r typecheck`、`pnpm --filter @mesh/web build`、`pnpm --filter @mesh/api db:init` 连续执行两次验证幂等。
- Web 端：ChatPage 支持群聊会话列表（群标记、人数、发送者前缀）、群聊气泡发送者头像/名称、创建群聊弹窗（仅好友多选、可选标题）、成员管理面板（改名、成员角色、移除、转让、添加好友进群、退群/解散提示）；无头浏览器实机验证见阶段交付报告。

## 未实现 / 待产品确认

- 群内任务请求（任务发起人/审批人/产物可见范围）、群内任务产物下载授权。
- 入群同意/邀请链接、群公告、@ 提及、成员昵称（群内备注）、免打扰、退出后重新加入保留历史、群主强制解散（仅最后一人退群解散）、群成员搜索、群聊 E2EE。
- 群聊附件对「退群成员曾发送的图片」以外的历史消息可见性采用「入群后可读全部群历史」的默认策略，是否需要「新成员不可见入群前历史」待产品确认。
- 账号注销已接入群聊处理：注销用户退出其全部未解散群聊，群主注销时自动转让给最早加入的剩余成员，最后一人注销则群聊解散（`routes/auth.ts` 注销事务内完成，并向剩余成员广播 `conversation.updated`）；离线群主的群管理不提供自动接管。
