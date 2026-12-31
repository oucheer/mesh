# ADR-018：群聊增强——群公告、@提及、邀请链接与入群审批

- 状态：已实现（2026-12-31）
- 关联：ADR-016（群聊 Phase 3 默认产品规则）、ADR-011（隐私策略）、ADR-015（本地 Agent 自动发现）
- 背景：ADR-016 落地了群聊基础能力，并把"群公告、@提及、入群审批与邀请链接"列为待产品确认项。本轮按与 ADR-016 相同的策略，采用一组保守默认规则先行实现可用能力，产品确认后可调整。

## 默认产品规则（待产品确认）

| 项 | 默认规则 |
| --- | --- |
| 群公告 | 仅群主可设置/清除；最长 500 字符；全员可见（会话头部横幅）；清除置空 |
| @ 提及 | 群文本消息按 `@昵称` 精确匹配当前群成员昵称（不含自己）；单条最多 10 人；被提及者收到 `message_mention` 站内通知；气泡内被提及昵称高亮 |
| 邀请链接 | 仅群主生成；默认 7 天有效；可重复使用；可随时撤销；非好友可凭链接申请入群 |
| 入群审批 | 凭链接一律进入待审批申请（不做免审批直入）；同一人重复申请返回同一 pending；群主在成员管理面板批准/拒绝；批准后立即入群；拒绝后可重新申请 |
| 申请限制 | 申请人不能已在群内（409 `ALREADY_MEMBER`）；申请人与任一现有成员存在拉黑关系则 403 `USER_BLOCKED`（申请与审批时双重校验）；群满 50 人拒绝批准（400 `GROUP_FULL`） |
| 限流 | 生成邀请链接 20 次/60 秒；申请加入 10 次/60 秒 |
| 审计 | `group.announcement`、`group.invite.create`、`group.invite.revoke`、`group.join.request`、`group.join.approve`、`group.join.reject` |

## 数据模型（迁移 000_v8）

- `conversations` 新增 `announcement TEXT`、`announcement_updated_at DATETIME`。
- `messages` 新增 `mentions TEXT`（JSON 数组，存被提及用户 id；direct/附件消息为 null）。
- 新表 `conversation_invites`：`token`（48 字节 hex，唯一）、`created_by_id`、`revoked_at`、`expires_at`；索引 `conversation_invites_conversation_id_idx`。
- 新表 `conversation_join_requests`：唯一约束 `(conversation_id, user_id)`，`status pending/approved/rejected`、`handled_by_id`、`handled_at`；索引 `(conversation_id, status)`。

## API 变更

| 端点 | 说明 |
| --- | --- |
| `PATCH /v1/conversations/:id` | body 支持 `{ title?, announcement? }`；公告更新单独审计为 `group.announcement` |
| `POST/GET /v1/conversations/:id/invites` | 生成 / 列出邀请链接（仅群主） |
| `DELETE /v1/conversations/:id/invites/:inviteId` | 撤销邀请链接（仅群主） |
| `POST /v1/group-join` | 凭 `{ token }` 申请加入（202 `{ outcome: "requested", ... }`）；重复申请幂等返回 |
| `GET /v1/conversations/:id/join-requests` | 待审批申请列表（仅群主） |
| `POST /v1/conversations/:id/join-requests/:requestId/approve|reject` | 审批（仅群主） |

契约新增：`GroupInviteDTO`、`GroupJoinRequestDTO`、`GroupJoinResultDTO`；`ConversationSummary` 增加 `announcement/announcementUpdatedAt`；`MessageDTO` 增加 `mentions`；错误码增加 `GROUP_FULL`、`ALREADY_MEMBER`、`INVITE_INVALID`、`JOIN_REQUEST_NOT_FOUND`；通知类型增加 `message_mention`、`group_join_requested`、`group_join_handled`。

## 安全与不变量

- 邀请链接 token 只在生成响应中对群主返回完整值；URL 形态为 `/?joinGroup=<token>`，前端登录后提交申请。
- 申请与审批环节都对"申请人与所有现有成员无拉黑关系"做校验；审批通过的事务内创建成员并落审计。
- 提及解析只匹配群成员昵称且不包含发送者本人，避免伪造提及非成员；通知走统一偏好过滤（`socialEnabled`）。
- @ 高亮仅是展示逻辑，实际提及关系以服务端持久化的 `mentions` 为准。
- 公告/邀请/审批均要求群主身份且会话未解散（复用 `getMembership` 的 404 语义）。

## 验证（TC-046 ~ TC-048）

- TC-046：公告仅群主可设置、越权 403、超长 400、成员列表可见、清除置空、审计 `group.announcement`。
- TC-047：`@昵称` 精确匹配写入 `mentions`、被提及通知、非成员昵称忽略、无提及消息 `mentions` 为空。
- TC-048：链接生成/撤销、无效 token 404、申请 202 幂等、群主收到 `group_join_requested`、待审批列表与越权 403、批准入群+审计+成员数变化、已在群内重复申请 409、拒绝通知与重复审批 409。

## 未实现 / 待产品确认

- 邀请链接不支持自定义有效期与一次性使用（当前统一 7 天、可重复）。
- 入群申请没有"免审批直入"开关；未做申请过期清理（rejected/approved 记录保留）。
- @ 提及仅支持昵称精确匹配，不支持 @全体成员、按 handle 提及或自动补全的模糊匹配增强（前端已有简单前缀过滤）。
- 公告无独立系统消息；变更通过 `conversation.updated` 广播刷新。
