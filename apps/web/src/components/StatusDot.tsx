export function StatusDot({ online }: { online?: boolean }) {
  return <span className={online ? "dot online" : "dot"} />;
}

export function stateText(state: string): string {
  switch (state) {
    case "accepted": return "已创建";
    case "queued": return "已排队";
    case "delivered_to_gateway": return "已送达 Gateway";
    case "processing": return "Agent 处理中";
    case "failed": return "失败";
    default: return state;
  }
}
