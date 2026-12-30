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

当前 Gateway CLI 是最小实现：子进程必须通过 stdout 返回最终文本，不支持双向流式协议、任务审批、结构化结果和进程常驻管理。命令映射必须由本机用户显式声明，避免远端好友消息触发任意命令。
