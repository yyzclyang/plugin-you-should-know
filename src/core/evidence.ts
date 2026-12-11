import type { ClaimCategory, EvidenceAnchor, EvidenceRef, ObservationSnapshot, SourceRole } from "./contracts";

export type EvidenceCheck = { anchors: EvidenceAnchor[] } | { problems: string[] };

export function includedChars(snapshot: ObservationSnapshot, eventId: string): number {
  return snapshot.fragments.reduce((n, f) => (f.eventId === eventId ? n + f.text.length : n), 0);
}

export function validateEvidence(
  snapshot: ObservationSnapshot,
  category: ClaimCategory,
  refs: EvidenceRef[],
  mustInclude: string[] = [],
): EvidenceCheck {
  const problems: string[] = [];
  const anchors: EvidenceAnchor[] = [];

  for (const ref of refs) {
    const frag = snapshot.fragments.find(f => f.eventId === ref.eventId && f.text.includes(ref.quote));
    if (frag) {
      anchors.push({ ...ref, role: frag.role, order: frag.order, locator: frag.locator });
    } else {
      // 诊断信息仅记录事件位置与错误类别，不回显原始日志引文或潜在控制字符
      problems.push(`事件 ${ref.eventId} 中找不到逐字引用`);
    }
  }

  const has = (role: SourceRole) => anchors.some(a => a.role === role);
  // 被裁剪的工具结果无法确认全貌，不得单独作为执行事实或声明冲突的定案依据
  const hasCompleteToolResult = anchors.some(a => {
    if (a.role !== "toolResult") return false;
    const frag = snapshot.fragments.find(f => f.eventId === a.eventId);
    return !!frag && includedChars(snapshot, a.eventId) === frag.contentChars;
  });

  if (category === "tradeoff") {
    if (!has("user")) problems.push("约束偏离/取舍需要引用用户约束或任务目标");
    if (!has("assistant") && !has("toolCall")) problems.push("约束偏离/取舍需要引用已采用的决定或已采取的行为");
  } else if (category === "claimConflict") {
    if (!has("assistant")) problems.push("声明冲突需要引用助手的原始声明");
    if (!hasCompleteToolResult) problems.push("声明冲突需要引用未被裁剪的完整工具结果");
  } else {
    if (!hasCompleteToolResult) problems.push("执行事实/遗漏需要引用未被裁剪的完整工具结果");
  }

  if (mustInclude.length && !anchors.some(a => mustInclude.includes(a.eventId))) {
    problems.push("复查证据未沿用候选原有的证据事件");
  }

  return problems.length ? { problems } : { anchors };
}
