# ADR-013：管理员审计运维、导出任务队列、通知 Webhook 与附件内容扫描

日期：2026-12-31
状态：已实施

## 背景

ADR-012 完成后，需求矩阵中仍明确标注的运维与安全缺口是：

1. 管理员全量审计视图、审计保留期限与后台导出任务队列；
2. 通知渠道除站内之外的可配置外部渠道（Webhook）；
3. 附件与任务产物的内容安全扫描；
4. 群聊（Phase 3）仍需先确认多成员产品规则，本轮不实现。

本轮在不引入外部 SaaS、不伪造厂商凭证的前提下，把上述可本地验证的运维与安全能力补齐。

## 决策

### 1. 管理员角色与最小权限

- `users.role`（`user` / `admin`，默认 `user`，迁移 `000_v5`）。管理员授予与撤销只能通过本机脚本 `pnpm --filter @mesh/api admin:set -- <handle> [--revoke]` 操作，不提供网络提权接口。
- `requireAdmin` 每次请求实时查询数据库角色，不信任 JWT 或客户端声明；撤销后立即生效。
- 管理接口仅覆盖：全量安全审计查询（`GET /v1/admin/audit-events`）、保留策略查询与手动清理（`GET /v1/admin/retention`、`POST /v1/admin/retention/run`）、创建审计导出任务（`POST /v1/exports` `kind=audit`）。
- 管理员审计视图只返回 `audit_events` 字段，不提供读取消息正文、附件内容或他人私聊的接口；管理员查询、导出与清理动作本身都写入审计。Web 端仅在 `role=admin` 时显示“管理审计”导航，服务端仍独立鉴权。

### 2. 后台导出任务队列（`export_jobs`）

- 支持 `personal`（个人数据 JSON，复用 `buildPersonalExport`）与 `audit`（管理员全量审计 CSV，可带筛选条件）两类任务。
- 单进程内顺序队列：创建任务写入 `queued`，请求返回 `202`；`setImmediate` 异步处理，每次只运行一个任务；服务重启时恢复 `queued` 任务。结果写入既有私有存储抽象（本地或 S3 驱动），任务完成后 24 小时内仅创建者可下载。
- 下载接口校验任务所有者（越权统一 404 `EXPORT_NOT_FOUND`）；未完成或失败 409 `EXPORT_NOT_READY`；过期 410 `EXPORT_EXPIRED`；下载写入 `export.download` 审计。
- 管理员审计导出任务下载时再次校验管理员角色（被撤销管理员后即使任务属于本人也不能下载）。
- 同步接口 `GET /v1/me/export` 保留以兼容既有调用方与 Web 端即时导出。
- 限制：面向单进程部署；尚未引入外部分布式任务队列（见 ADR-007 单进程约束）。

### 3. 数据保留期限（`services/retention.ts`）

- `MESH_AUDIT_RETENTION_DAYS` 控制审计日志保留天数：默认 180，`0` 关闭自动清理，上限 3650；非法值回退默认值。
- 清理范围：超过保留期限的审计事件、已过期的 OAuth state / 一次性登录码、已过期的分片上传会话（含临时目录）、已过期的导出任务（含存储对象）。
- 服务启动后延迟执行一次并每 6 小时执行；管理员可调用 `POST /v1/admin/retention/run` 手动触发，可传 `olderThanDays`（1–3650）覆盖当次保留天数，结果写入 `admin.retention.run` 审计。

### 4. 通知 Webhook 渠道（`notification_webhooks` / `notification_deliveries`）

- 用户级配置：`GET/PUT /v1/me/notification-channels/webhook`；URL 与启用开关可更新，签名密钥在首次生成或轮换时仅返回一次。
- 签名密钥用 `JWT_SECRET` 经 `scrypt` 派生的 AES-256-GCM 密钥加密保存；接口与审计均不回显明文密钥或 URL，审计仅记录 `enabled / url_changed / secret_rotated`。
- SSRF 防护：默认仅允许 `https`，拒绝带用户名/密码的 URL，拒绝 `localhost`、`.local`、`.internal` 以及解析到回环、私网、CGNAT、链路本地、组播/保留地址（含 IPv4 映射 IPv6）的主机；投递时禁止跟随重定向（3xx 视为失败）。仅非生产环境显式设置 `MESH_WEBHOOK_ALLOW_PRIVATE=true` 时允许 http/内网地址（用于本地与测试，生产环境忽略该变量）。
- 事件来源：仅当站内通知通过用户偏好（类别开关 + 类型静音）后创建成功才入队，被静音或关闭的事件不会触发 Webhook。
- 投递请求：`POST` JSON `{id,type,title,body,resourceType,resourceId,createdAt}`，头部 `X-Mesh-Event-Id`、`X-Mesh-Timestamp`（Unix 秒）、`X-Mesh-Signature: sha256=HMAC-SHA256(secret, timestamp + "." + body)`；超时 5 秒；失败后 30 秒、2 分钟各重试一次，最多 3 次，最终状态保存在 `notification_deliveries`（仅保存状态码与错误摘要，不保存正文副本）。
- 投递为异步执行，不阻塞站内通知；定时器每 15 秒处理到期重试。

### 5. 附件/产物内容安全扫描（`services/content-scan.ts`）

- 通过环境变量选择启用 ClamAV `clamd` INSTREAM 协议扫描：`MESH_CLAMD_HOST`（启用）、`MESH_CLAMD_PORT`（默认 3310）、`MESH_SCAN_TIMEOUT_MS`、`MESH_SCAN_FAIL_OPEN`（默认关闭即 fail-closed）。
- 扫描点：单附件直传、分片上传合并后、任务产物上传（Gateway 设备凭证）。命中恶意特征返回 `422 CONTENT_BLOCKED` 且不写入存储/数据库；扫描服务不可用或超时默认返回 `503 SCAN_UNAVAILABLE`，仅显式设置 `MESH_SCAN_FAIL_OPEN=true` 时放行。
- 拦截与不可用事件写入审计（`attachment.scan` / `task.artifact` 且 `decision=deny`）；成功扫描不额外写审计（上传本身已有 `attachment.upload` / `task.artifact`）。
- 未内置杀毒引擎；未配置 `MESH_CLAMD_HOST` 时不扫描（保持既有部署兼容），是否强制生产启用由部署方决定。

## 安全不变量

- 未授权用户无法访问管理员接口；角色变更实时生效。
- 导出结果仅所有者可下载，过期即失效；不包含密码哈希、令牌、设备凭证、存储路径。
- 管理员全量审计不包含消息正文；管理员操作本身可审计。
- Webhook 拒绝内网/保留地址与重定向，签名密钥加密保存且不落日志；被偏好过滤的通知不投递。
- 扫描失败默认拒绝上传；命中恶意特征不落库不落盘。

## 未实现 / 外部条件

- 群聊（Phase 3）、E2EE、Tauri 桌面壳、移动端。
- 桌面/邮件/推送通知渠道；Webhook 的独立出站代理/队列（当前为单进程投递）。
- 真实 ClamAV 实例联调由部署方提供；生产 PostgreSQL/Redis、真实云 S3 联调仍受当前环境限制。
- 管理员控制台仅覆盖审计与保留，不含企业组织/SSO/策略控制台。
- Webhook 未引入独立出站代理或连接级 IP 绑定，DNS 重绑定风险需部署方通过出口防火墙/DNS 策略进一步缓解；当前按单进程内定时重试实现。
