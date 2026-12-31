export function StatusDot({ online }: { online?: boolean }) {
  return <span className={online ? "dot online" : "dot"} />;
}

export function stateText(state: string): string {
  switch (state) {
    case "accepted": return "已创建";
    case "queued": return "已排队";
    case "delivered_to_gateway": return "已送达 Gateway";
    case "processing": return "Agent 处理中";
    case "awaiting_approval": return "等待审批";
    case "completed": return "已完成";
    case "rejected": return "已拒绝";
    case "cancelled": return "已取消";
    case "expired": return "已过期";
    case "failed": return "失败";
    default: return state;
  }
}

export function taskStatusText(status: string): string {
  switch (status) {
    case "awaiting_approval": return "等待审批";
    case "queued": return "已批准，等待执行";
    case "processing": return "Agent 执行中";
    case "completed": return "已完成";
    case "failed": return "执行失败";
    case "rejected": return "已拒绝";
    case "cancelled": return "已取消";
    case "expired": return "已过期";
    default: return status;
  }
}

export function taskEventText(type: string): string {
  switch (type) {
    case "requested": return "发起任务请求";
    case "approval_step": return "审批步骤更新";
    case "approved": return "审批通过";
    case "rejected": return "所有者拒绝";
    case "dispatched": return "已投递到 Gateway";
    case "processing": return "Agent 开始执行";
    case "completed": return "执行完成";
    case "failed": return "执行失败";
    case "cancelled": return "任务取消";
    case "expired": return "任务过期";
    case "retry": return "重试任务（新 attempt）";
    case "artifact": return "上传任务产物";
    default: return type;
  }
}

export function taskToolText(tool: string): string {
  switch (tool) {
    case "read_files": return "读取指定路径文件";
    case "shell": return "执行命令";
    default: return tool;
  }
}
