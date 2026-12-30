# 11｜API 接口需求与契约草案

> 本文件定义 API 资源与行为，不提供实现代码。具体路径、字段命名和版本策略可在技术评审后调整。

## 1. 通用约定

- API 版本前缀建议：/v1。
- 所有业务请求必须携带 MESH session 认证。
- 高风险写操作支持幂等键。
- 列表接口使用游标分页；排序字段必须稳定。
- 所有时间戳统一使用 UTC；客户端按本地时区展示。
- 错误响应应包含稳定 error_code、可读 message、request_id；不得包含堆栈或凭证。

## 2. 身份与账号

| 操作 | 资源建议 | 说明 |
|---|---|---|
| 注册 | POST /v1/auth/register | 创建 MESH 身份或原生凭证 |
| 登录 | POST /v1/auth/login | 建立 MESH 会话 |
| 退出 | POST /v1/auth/logout | 撤销当前会话 |
| 查看当前用户 | GET /v1/me | 获取 MESH profile |
| 更新资料 | PATCH /v1/me | 修改昵称、头像、简介和隐私 |
| 发起 Provider 授权 | POST /v1/auth/providers/{provider}/authorize | 生成 state、redirect 和授权上下文 |
| Provider 回调 | GET /v1/auth/providers/{provider}/callback | 验证 state 并完成外部身份关联/登录 |
| 解绑 Provider | DELETE /v1/me/identities/{identity_id} | 需检查是否保留其他登录恢复方式 |

## 3. Agent 与设备

| 操作 | 资源建议 | 说明 |
|---|---|---|
| 创建配对会话 | POST /v1/devices/pairings | 返回短时一次性配对码 |
| 完成配对 | POST /v1/devices/pairings/complete | 绑定 Gateway 设备 |
| 设备列表 | GET /v1/devices | 仅本人设备 |
| 撤销设备 | DELETE /v1/devices/{device_id} | 立即撤销连接凭证 |
| Agent 列表 | GET /v1/agents | 本人拥有的 Agent |
| 添加 Agent | POST /v1/agents | 创建逻辑 Agent 实例 |
| 更新 Agent | PATCH /v1/agents/{agent_id} | 名称、默认、可见性等 |
| 删除 Agent | DELETE /v1/agents/{agent_id} | 撤销权限并处理在途任务 |
| 分享 Agent | POST /v1/agents/{agent_id}/permissions | 给指定好友授权 |
| 撤销分享 | DELETE /v1/agents/{agent_id}/permissions/{permission_id} | 即时生效 |

## 4. 好友

| 操作 | 资源建议 | 说明 |
|---|---|---|
| 精确搜索 | GET /v1/users/lookup?handle=... | 返回可公开资料 |
| 发送申请 | POST /v1/friend-requests | 支持幂等和频率限制 |
| 申请列表 | GET /v1/friend-requests | 分入站/出站 |
| 接受/拒绝 | POST /v1/friend-requests/{id}/decision | 接受或拒绝 |
| 撤回申请 | DELETE /v1/friend-requests/{id} | 仅申请发起方 |
| 好友列表 | GET /v1/friends | 支持游标分页 |
| 删除好友 | DELETE /v1/friends/{user_id} | 按策略撤销关系授权 |
| 拉黑/解除 | POST/DELETE /v1/blocks/{user_id} | 阻止消息与新申请 |

## 5. 会话与消息

| 操作 | 资源建议 | 说明 |
|---|---|---|
| 会话列表 | GET /v1/conversations | 当前用户会话 |
| 创建/获取一对一会话 | POST /v1/conversations/direct | 仅限好友关系 |
| 消息历史 | GET /v1/conversations/{id}/messages | 游标分页 |
| 发送消息 | POST /v1/conversations/{id}/messages | 校验类型、目标 Agent 和权限 |
| 已读回执 | POST /v1/conversations/{id}/read-receipts | 更新 last_read_sequence |
| 撤回消息（后续） | POST /v1/messages/{id}/recall | 限制时间窗和权限 |

## 6. 任务和审批

| 操作 | 资源建议 | 说明 |
|---|---|---|
| 创建任务请求 | POST /v1/tasks | 从 task_request 消息创建 |
| 任务列表 | GET /v1/tasks | 按状态、用户和时间过滤 |
| 任务详情 | GET /v1/tasks/{task_id} | 显示授权、审批和执行状态 |
| 审批 | POST /v1/tasks/{task_id}/approval | 批准/拒绝并绑定授权范围 |
| 取消 | POST /v1/tasks/{task_id}/cancel | 取消请求及结果确认 |
| 任务事件 | GET /v1/tasks/{task_id}/events | 事件流/分页历史 |

## 7. Realtime/Gateway 协议需求

- Gateway 通过认证后的长连接建立 session。
- 服务端向 Gateway 下发待投递消息、撤销通知和任务审批结果。
- Gateway 回传心跳、Agent 状态、投递 ACK、Agent 事件和任务结果。
- 每个事件有 event_id、device_id、agent_id、message_id/task_id、sequence、timestamp。
- 事件重复投递必须可去重；Gateway 重连后从最后确认位置恢复。
- Gateway 协议需明确最大帧大小、心跳间隔、退避策略、版本协商与强制升级机制。

## 8. Webhook/Push

MVP 不要求第三方 Agent 开放公网 webhook。未来若支持，必须验证签名、时间戳、重放窗口、来源身份和任务关联；Webhook URL 需要 SSRF 防护和域名/IP 限制。

## 9. 错误码类别

- AUTH_REQUIRED / AUTH_EXPIRED
- PROVIDER_NOT_AVAILABLE / PROVIDER_AUTH_REQUIRED
- USER_NOT_FOUND / FRIEND_REQUEST_PENDING / FRIEND_REQUIRED
- USER_BLOCKED / RATE_LIMITED
- AGENT_NOT_FOUND / AGENT_OFFLINE / AGENT_NOT_SHARED
- PERMISSION_DENIED / APPROVAL_REQUIRED
- MESSAGE_DUPLICATE / MESSAGE_EXPIRED
- TASK_NOT_CANCELLABLE / TASK_FAILED
- VALIDATION_ERROR / INTERNAL_ERROR

## 10. API 契约评审检查

- 任何资源 ID 是否做了所有权和租户范围校验？
- 是否避免通过错误差异泄露用户是否存在？
- 是否设置分页上限和请求体大小限制？
- 是否有幂等策略？
- 是否能追踪请求与异步任务？
- 是否在日志中剔除 token、私聊内容和本机敏感路径？
