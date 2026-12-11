import type { Matter } from "./contracts";

export type CheckTrigger = "turnEnd" | "manual";
export type SkipReason = "noNewActivity" | "unchanged" | "awaitingDisplay" | "cooldown";

export type ScheduleDecision =
  | { action: "confirm"; reason: "candidate" | "newActivity" | "manual" }
  | { action: "observe"; reason: "turnEnd" | "manual" }
  | { action: "skip"; reason: SkipReason };

export interface ScheduleView {
  trigger: CheckTrigger;
  now: number;
  active: Matter | null;
  latestOrder: number;
  lastObserveOrder: number | null;
  lastAttemptAt: number | null;
  minIntervalMs: number;
}

// 首版仅在整轮交付或手动触发时检查；不做隐式忽略降频
export function decideCheck(v: ScheduleView): ScheduleDecision {
  if (!v.latestOrder) return { action: "skip", reason: "noNewActivity" };

  const cooled = v.trigger === "manual" || v.minIntervalMs <= 0 || v.lastAttemptAt === null || v.now - v.lastAttemptAt >= v.minIntervalMs;

  if (v.active?.status === "confirmed") {
    if (v.latestOrder <= v.active.progressOrder) return { action: "skip", reason: "awaitingDisplay" };
    // 待展示的晚到提醒已有新活动：立即进入复核（确认仍成立或撤回），不受新发现冷却限制
    return { action: "confirm", reason: v.trigger === "manual" ? "manual" : "newActivity" };
  }

  if (v.active?.status === "candidate") {
    return { action: "confirm", reason: v.trigger === "manual" ? "manual" : "candidate" };
  }

  if (v.lastObserveOrder !== null && v.latestOrder <= v.lastObserveOrder) {
    return { action: "skip", reason: "unchanged" };
  }

  if (!cooled) return { action: "skip", reason: "cooldown" };
  return { action: "observe", reason: v.trigger };
}
