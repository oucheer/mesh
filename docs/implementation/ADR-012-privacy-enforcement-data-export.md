# ADR-012：隐私策略真实执行与个人数据导出

日期：2026-12-31
状态：已采纳（本地单进程形态）

## 背景

ADR-011 交付后复查 `docs/04`（功能规格）与 `docs/12`（安全、隐私与权限模型）发现两处“文档已要求、实现未真正落地”的缺口：

1. **在线状态可见性泄漏**：`toProfile` 对 `presenceVisibility=friends` 只判断了“查看者不是本人”，没有校验双方是否为好友，任何能搜索到该用户的登录用户都能看到在线状态。
2. **好友申请缺少接收方策略**：`docs/04 §9` 要求“谁可以向我发送好友申请：全部 / 有共同关系 / 关闭”，数据模型只有资料可见性与在线状态可见性，申请接口未执行任何接收方策略。

同时 `docs/04 §2` 要求“用户可下载或删除个人数据”，此前只有账号注销，没有数据导出能力。

## 决策

### 1. 在线状态可见性统一执行

- 新增 `services/privacy.ts` 的 `isPresenceVisibleTo(visibility, { isSelf, isFriend })`：
  - `everyone`：任意登录用户可见；
  - `friends`：仅本人与**真实好友关系**可见；
  - `nobody`：仅本人可见。
- `toProfile(user, viewerId, { isFriend })` 不再自行推断关系，调用方必须明确传入是否为好友；新增异步 `toProfileForViewer` 通过 `areFriends` 解析真实关系。
- 所有输出用户资料的入口统一使用解析后的结果：MESH ID 搜索、好友列表、会话列表与创建、消息搜索、任务参与者资料、Agent 授权对象资料。好友申请事件与待处理列表中的双方尚非好友，按非好友处理。
- 保留资料可见范围（`profileVisibility`）原语义：`everyone` 可被搜索、`friends` 仅好友可搜索到、`nobody` 搜索返回 404。

### 2. 好友申请策略

- 新增 `users.friend_request_policy`（迁移 `000_v4`），枚举 `everyone`（默认）/ `mutual` / `nobody`，由 `PATCH /v1/me` 校验并更新，`GET/PATCH /v1/me` 返回该字段。
- `POST /v1/friend-requests` 的判定顺序：
  1. 参数校验、频率限制（沿用每发送者每小时 10 次）；
  2. 双方存在拉黑关系 → 403 `USER_BLOCKED`；
  3. 已是好友 → 返回 `already_friends`；
  4. 自己已有待处理申请 → 409 `FRIEND_REQUEST_PENDING`；
  5. 对方已向我发过待处理申请 → 直接合并接受（对方此前已主动发起，不受其当前申请策略回溯影响）；
  6. 校验接收方 `friendRequestPolicy`：`nobody` 拒绝；`mutual` 要求双方至少存在一名共同好友；拒绝返回 403 `FRIEND_REQUEST_NOT_ALLOWED`，并写入 `friend.request` / `decision=deny` / `detail=policy:nobody|policy:mutual_required` 审计；
  7. 创建申请并发送通知。
- “共同好友”指同时与双方存在 `friendships` 记录的其他用户，不包含双方彼此；仅通过直接会话但非好友的关系不算共同关系。
- 策略只约束**新的好友申请**：已存在的待处理申请仍可由接收方接受/拒绝；被拉黑、已是好友等既有分支顺序不变。

### 3. 资料字段校验

- `PATCH /v1/me` 的 `avatarUrl` 仅接受空值或 `http(s)://` 开头且不超过 500 字符的 URL，避免存储 `javascript:` 等危险协议链接；未提供时保持不变。

### 4. 个人数据导出

- 新增 `GET /v1/me/export`（需登录，每用户每小时最多 5 次，超限 429 `RATE_LIMITED`），同步返回 JSON：
  - 包含：账号资料与隐私设置（`account`）、好友及备注、我拉黑的用户、我参与的会话及消息（含附件元数据，不含文件内容）、我的 Agent（能力、审批策略、分享对象）、我的设备（不含凭证）、与我相关的任务（目标、范围、状态、审批步骤、产物元数据）、我的通知、通知偏好、已绑定登录身份（provider/subject/显示名）、登录会话元数据、与我相关的安全日志；
  - 不包含：密码哈希、JWT/会话令牌、设备凭证摘要、配对码、OAuth state/登录码摘要、附件/产物的存储内部路径、其他用户与我无关的会话或消息。
- 响应头 `Content-Disposition: attachment; filename="mesh-export-<handle>-<YYYY-MM-DD>.json"`、`Cache-Control: no-store`；导出动作写入 `user.data_export` 审计。Web 设置页提供“导出我的数据（JSON）”按钮（通过带鉴权的 blob 下载）。

### 5. Web 设置页

- 个人资料面板明确三项隐私设置语义：资料可见范围（谁可以搜索到我）、在线状态可见范围（`friends` 仅真实好友可见）、谁可以向我发送好友申请（所有人 / 仅与我有共同好友的人 / 关闭）。
- 新增“个人数据”面板与导出按钮；安全日志页补充 `user.data_export` 的中文动作标签。

## 理由与边界

- 隐私设置此前只“存起来”而未在所有出口一致执行，属于 P0 安全缺陷；本轮把判断收敛到单一策略函数并在所有出口复用，避免继续分叉。
- 好友申请策略放在“共同好友”定义清晰且不引入额外角色模型的前提下实现；`mutual` 判定使用好友关系交集，不泄露对方好友列表。
- 数据导出为本地单进程同步实现，未引入导出任务队列、邮件投递或对象存储归档；导出体量很大时仍会一次性序列化到内存，生产化时需改为后台任务并分片签名下载。
- 本轮未改变资料可见范围枚举（仍为 `everyone/friends/nobody`），也未实现“仅知道 ID 的人可见”的额外枚举；`docs/18` 中未确认的隐私枚举仍待产品确认。
- 未实现管理员全量审计视图、数据保留期限与自动清理；好友申请策略不适用于“对方此前已发起、待我处理”的申请。

## 影响

- 迁移：`apps/api/prisma/migrations/000_v4/migration.sql`（`users.friend_request_policy`，默认 `everyone`），`db:init` 继续可重复执行。
- 契约：错误码新增 `FRIEND_REQUEST_NOT_ALLOWED`；新增 `VisibilityScope`、`FriendRequestPolicy`，`SelfProfile` 增加 `friendRequestPolicy`。
- API：`PATCH /v1/me` 新增 `friendRequestPolicy` 校验与 `avatarUrl` 校验；`POST /v1/friend-requests` 执行接收方策略；新增 `GET /v1/me/export`。
- 测试：`tests/privacy.test.ts` 覆盖在线状态三种可见范围（好友/陌生人/列表/会话）、资料可见范围、好友申请策略（默认/nobody/mutual/反向待处理/非法值/审计）、头像地址校验、数据导出（内容、敏感字段排除、他人私有消息排除、附件头、未登录 401、审计）。
