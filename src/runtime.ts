import type { Database } from "bun:sqlite";
import { adapters } from "./adapters";
import { normalizeRoot, type Client } from "./config";
import {
  emptyCoreState,
  type EvidenceAnchor,
  type Matter,
  type SessionCoreState,
} from "./core/contracts";
import { fingerprintOf } from "./core/dedup";
import {
  effectiveSwitch,
  listSessionObservations,
  updateObserveMeta,
  upsertObservation,
  type ObservationRow,
  type SessionRow,
} from "./storage/repo";
import { tx } from "./storage/sqlite";

export interface EffectiveSwitch {
  enabled: boolean;
  source: "project" | "global" | "default" | "native";
  detail?: string;
}

// _hook、_worker 和 status 共用的唯一启停判定函数
export function effectiveClientSwitch(db: Database, root: string, client: Client): EffectiveSwitch {
  const norm = normalizeRoot(root);
  const adapter = adapters[client];
  if (adapter.nativeSwitchOf) {
    const native = adapter.nativeSwitchOf(norm);
    if (native.problem) return { enabled: false, source: "native", detail: native.problem };
    if (native.source !== null) {
      const dbRes = effectiveSwitch(db, norm, client);
      // 原生文件明确关闭时始终以关闭为准；若原生打开而 DB 未显式关闭则打开，若 DB 显式项目级关闭则尊重项目级关闭
      if (!native.enabled) return { enabled: false, source: "native", detail: native.source };
      if (dbRes.source === "project" && !dbRes.enabled) return { enabled: false, source: "project" };
      return { enabled: true, source: dbRes.source === "project" ? "project" : "native", detail: native.source };
    }
  }
  return effectiveSwitch(db, norm, client);
}

export function rowToMatter(row: ObservationRow): Matter {
  let evidence: EvidenceAnchor[] = [];
  try {
    evidence = JSON.parse(row.evidence_json) as EvidenceAnchor[];
  } catch {
    evidence = [];
  }
  return {
    id: row.id,
    sessionKey: row.session_key,
    status: row.status,
    category: row.category,
    subject: row.subject,
    headline: row.headline,
    explanation: row.explanation,
    impact: row.impact,
    evidence,
    progressOrder: row.progress_order,
    confirmTries: row.confirm_tries,
    createdAt: row.created_at,
    shownAt: row.shown_at,
  };
}

export function matterToRow(m: Matter): ObservationRow {
  return {
    id: m.id,
    session_key: m.sessionKey,
    status: m.status,
    category: m.category,
    subject: m.subject,
    headline: m.headline,
    explanation: m.explanation,
    impact: m.impact,
    evidence_json: JSON.stringify(m.evidence),
    fingerprint: fingerprintOf(m.sessionKey, m),
    progress_order: m.progressOrder,
    confirm_tries: m.confirmTries,
    created_at: m.createdAt,
    shown_at: m.shownAt,
  };
}

export function loadCoreState(db: Database, row: SessionRow): SessionCoreState {
  const rows = listSessionObservations(db, row.session_key);
  const matters = rows.map(rowToMatter);
  const active = matters.find(m => m.status === "candidate" || m.status === "confirmed") ?? null;
  const history = matters.filter(m => m.status === "shown" || m.status === "withdrawn");
  return {
    ...emptyCoreState(row.session_key),
    active,
    history,
    lastObserveOrder: row.last_observe_order,
    lastAttemptAt: row.last_attempt_at,
  };
}

export function saveCoreState(db: Database, sessionKey: string, state: SessionCoreState): void {
  tx(db, () => {
    const all = [...(state.active ? [state.active] : []), ...state.history];
    for (const m of all) upsertObservation(db, matterToRow(m));
    updateObserveMeta(db, sessionKey, {
      lastObserveOrder: state.lastObserveOrder,
      lastAttemptAt: state.lastAttemptAt,
    });
  });
}
