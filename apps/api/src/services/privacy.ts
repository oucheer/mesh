import { db } from "../db.js";

/**
 * 隐私策略判断（不依赖路由层）：
 * - 资料可见范围（profileVisibility）决定能否通过 MESH ID 搜索/查看资料；
 * - 在线状态可见范围（presenceVisibility）决定谁能看到 online；friends 仅对真实好友可见；
 * - 好友申请策略（friendRequestPolicy）决定谁可以向我发起新的好友申请。
 */
export function isPresenceVisibleTo(
  visibility: string,
  options: { isSelf: boolean; isFriend: boolean },
): boolean {
  if (options.isSelf) return true;
  if (visibility === "everyone") return true;
  if (visibility === "friends") return options.isFriend;
  return false;
}

async function friendIdsOf(userId: string): Promise<Set<string>> {
  const rows = await db.friendship.findMany({
    where: { OR: [{ userAId: userId }, { userBId: userId }] },
    select: { userAId: true, userBId: true },
  });
  const ids = new Set<string>();
  for (const row of rows) {
    ids.add(row.userAId === userId ? row.userBId : row.userAId);
  }
  return ids;
}

/** 是否存在同时与双方都是好友的用户（不含双方彼此）。 */
export async function hasMutualFriend(aId: string, bId: string): Promise<boolean> {
  if (aId === bId) return false;
  const [aFriends, bFriends] = await Promise.all([friendIdsOf(aId), friendIdsOf(bId)]);
  for (const id of aFriends) {
    if (bFriends.has(id)) return true;
  }
  return false;
}

export type FriendRequestPolicyDecision =
  | { allowed: true }
  | { allowed: false; reason: "nobody" | "mutual_required" };

export async function evaluateFriendRequestPolicy(
  receiver: { id: string; friendRequestPolicy: string },
  senderId: string,
): Promise<FriendRequestPolicyDecision> {
  if (receiver.friendRequestPolicy === "nobody") {
    return { allowed: false, reason: "nobody" };
  }
  if (receiver.friendRequestPolicy === "mutual") {
    return (await hasMutualFriend(senderId, receiver.id))
      ? { allowed: true }
      : { allowed: false, reason: "mutual_required" };
  }
  // everyone 与未知的历史值均按默认开放处理；写入时已做枚举校验。
  return { allowed: true };
}
