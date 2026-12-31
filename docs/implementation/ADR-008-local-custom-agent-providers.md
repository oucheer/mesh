# ADR-008：本地与自定义 Agent Provider 一等接入

日期：2026-12-30
状态：已接受

## 背景

早期契约把 Agent Provider 限定为 Codex、Claude Code、WorkBuddy 和 Echo，并在 UI/API 中依据官方接入状态拦截连接。用户明确要求：Agent 直接连接当前本地环境，不需要官方授权；本机所有 Agent 都应支持连接，不能只支持固定三家。

## 决策

- `AgentProvider` 从固定枚举改为规范化字符串标识：小写字母开头，只允许小写字母、数字、下划线和连字符，长度不超过 64。
- 已知 Provider 名称仅保留为展示元数据，不作为可用性准入判断。
- 内置 Echo 仍然是进程内演示 Provider。
- 非 Echo Provider 通过本地 Gateway CLI 投递。Gateway 根据本机配置文件中的 `agentId -> command` 映射启动 Agent，远端消息不能选择或修改本地命令。
- Gateway 使用无 shell 的 `spawn()`，把投递事件以一行 JSON 写入子进程 stdin，并回传 stdout 文本。
- Agent 在线状态只反映 Gateway 上报或数据库真实状态，不由 Provider 名称推断或覆盖。

## 影响与边界

该决策解除了“官方授权 Provider 白名单”的 Agent 接入限制，但不改变服务端安全边界：消息仍必须通过登录、好友关系、拉黑和 Agent 分享授权检查；设备撤销后旧 Gateway 凭证立即失效。

Provider OAuth 登录身份是另一个需求，本决策不实现登录身份关联，也不将 Provider token 用作 MESH session。

## 局限

当前 Gateway CLI 不提供流式输出或多轮工具会话协议；普通消息只回传最终文本。任务执行能力由本机 `taskCommand` 与 `allowedTools` 白名单显式开启，未配置时任务会明确失败。任务命令可通过 stdout JSON 返回 `result` 与 `artifacts`（见 ADR-010），Gateway 读取工作目录内的文件后以设备凭证上传为任务产物。Gateway 进程内以 `taskId` 去重，但不持久化任务租约；Gateway 重启后的重复执行风险由服务端终态和任务 ID 约束降低，后续版本应持久化租约与执行记录。命令映射必须由本机用户显式声明，避免远端好友消息触发任意命令。

任务审批、取消与附件能力见 ADR-009；通知偏好、安全日志、任务重试与产物、多附件与分片上传见 ADR-010。
