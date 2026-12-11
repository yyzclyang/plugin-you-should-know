import type { Matter, SessionCoreState } from "./contracts";

export type MatterKey = Pick<Matter, "category" | "subject" | "evidence"> & {
  impact?: string;
};

const normalizeText = (s: string) =>
  s
    .trim()
    .replace(/[。！!.,，；;]+$/g, "")
    .replace(/\s+/g, " ")
    .toLowerCase();
const anchorKey = (m: MatterKey) => [...new Set(m.evidence.map(a => a.eventId))].sort().join(",");

export function fingerprintOf(sessionKey: string, m: MatterKey): string {
  return [sessionKey, m.category, normalizeText(m.subject), anchorKey(m)].join("|");
}

function sameMatter(a: MatterKey, b: MatterKey): boolean {
  return a.category === b.category && (normalizeText(a.subject) === normalizeText(b.subject) || anchorKey(a) === anchorKey(b));
}

function isRepeat(prior: Matter, candidate: MatterKey): boolean {
  if (prior.status === "withdrawn") return false;
  if (prior.status === "candidate" || prior.status === "confirmed") return true;
  // 已展示过的事项，必须同时满足：① 包含顺序晚于上次 progressOrder 的新证据；② 影响发生实质变化
  const hasNewerEvidence = candidate.evidence.some(a => a.order > prior.progressOrder);
  if (!hasNewerEvidence) return true;
  if (candidate.impact !== undefined && normalizeText(candidate.impact) === normalizeText(prior.impact)) {
    return true;
  }
  return false;
}

export function findSameMatter(state: SessionCoreState, candidate: MatterKey): Matter | null {
  const priors = state.active ? [state.active, ...state.history] : state.history;
  return priors.find(p => sameMatter(p, candidate) && isRepeat(p, candidate)) ?? null;
}
