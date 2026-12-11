import type { Database } from "bun:sqlite";
import { statSync } from "node:fs";
import { adapters, type FormatOptions, type HookOutput } from "./adapters";
import { dataDir, resolveConfig, type Client } from "./config";
import type { Matter } from "./core/contracts";
import { effectiveClientSwitch, loadCoreState, saveCoreState } from "./runtime";
import { getJob, getSession, isPending, registerJob, setProgress, touchSession, type SessionRow } from "./storage/repo";
import { tx } from "./storage/sqlite";

const pollIntervalMs = 80;

export interface HookDeps {
  db: Database;
  configDir?: string;
  wake: () => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  formatOpts?: FormatOptions;
}

const sizeOf = (path: string): number | null => {
  try {
    return statSync(path).size;
  } catch {
    return null;
  }
};

// 仅当会话的 file_gen 与路径均与本 Hook 捕获的快照一致时才读取并推进游标；若已被并发切换则立即返回 false 退出旧 Hook
function pullProgress(db: Database, client: Client, row: SessionRow, path: string, expectedGen: number): boolean {
  const adapter = adapters[client];
  const current = getSession(db, row.session_key);
  if (!current || current.file_gen !== expectedGen) return false;
  if (current.transcript_path && current.transcript_path !== path) return false;

  const startCursor = current.cursor;
  const delta = adapter.read(path, row.session_key, {
    cursor: current.cursor,
    cursorLines: current.cursor_lines,
    turnId: current.turn_id,
  });
  const fileShrank = (sizeOf(path) ?? Infinity) < startCursor;
  const reset = fileShrank && delta.cursor < startCursor;
  let latest = reset ? 0 : current.latest_order;
  for (const e of delta.events) {
    if (e.order > latest) latest = e.order;
  }
  const updated = setProgress(db, row.session_key, {
    cursor: delta.cursor,
    cursorLines: delta.cursorLines,
    latestOrder: latest,
    turnId: delta.turnId ?? current.turn_id,
    clue: current.clue,
    reset,
    expectedGen,
  });
  if (!updated) return false;
  // 若写入前已被另一 Hook 推进了代次，放弃本 Hook
  if (!reset && updated.file_gen !== expectedGen) return false;
  Object.assign(row, updated);
  return true;
}

function toCompactReminder(m: Matter): HookOutput["reminder"] {
  return {
    id: m.id,
    headline: m.headline,
    impact: m.impact,
    evidence: m.evidence.slice(0, 2).map(a => ({ role: a.role, quote: a.quote })),
  };
}

// 原子领取已确认且未过期的提醒：同一事务内以权威会话记录核对开关、file_gen 与最新进度
function claimReadyReminder(db: Database, row: SessionRow, expectedGen: number): HookOutput {
  return tx(db, () => {
    if (!effectiveClientSwitch(db, row.root, row.client).enabled) return {};
    const freshRow = getSession(db, row.session_key);
    if (!freshRow || freshRow.file_gen !== expectedGen) return {};
    const state = loadCoreState(db, freshRow);
    const m = state.active;
    if (!m || m.status !== "confirmed") return {};
    if (freshRow.latest_order > m.progressOrder) return {};
    const shown: Matter = { ...m, status: "shown", shownAt: Date.now() };
    saveCoreState(db, row.session_key, {
      ...state,
      active: null,
      history: [...state.history, shown],
    });
    return { reminder: toCompactReminder(shown) };
  });
}

export async function runHook(client: Client, raw: unknown, deps: HookDeps): Promise<HookOutput> {
  const adapter = adapters[client];
  const input = adapter.parseHook(raw);
  if (!input) return {};

  // 入口统一三态开关判定：未开启直接返回 {}（<5ms 短路）
  if (!effectiveClientSwitch(deps.db, input.root, client).enabled) return {};

  const cfgDir = deps.configDir ?? dataDir();
  const resolved = resolveConfig(input.root, cfgDir);
  if (!resolved.model) return {};

  const isFinal = adapter.isFinalTurnEvent(input);
  const isDisplay = adapter.isDisplayPoint(input);

  // 非终态也非展示点（例如 Antigravity 中间带 tool_calls 的 PostInvocation 或 PostToolUse）：
  // 零等待，仅登记会话与推进游标（若已有路径或已登记路径）后立刻返回 {}
  if (!isFinal && !isDisplay) {
    const row = touchSession(deps.db, {
      client,
      root: input.root,
      sessionId: input.sessionId,
      transcriptPath: input.transcriptPath,
    });
    const transcriptPath = input.transcriptPath ?? row.transcript_path;
    if (transcriptPath) {
      pullProgress(deps.db, client, row, transcriptPath, row.file_gen);
    }
    return {};
  }

  const row = touchSession(deps.db, {
    client,
    root: input.root,
    sessionId: input.sessionId,
    transcriptPath: input.transcriptPath,
  });
  const transcriptPath = input.transcriptPath ?? row.transcript_path;

  if (transcriptPath) {
    if (!pullProgress(deps.db, client, row, transcriptPath, row.file_gen)) return {};
  }
  const boundGen = row.file_gen;

  const canShowHere = adapter.canDisplayInteractive(deps.formatOpts);

  // 晚到兜底展示点（如 Antigravity PreInvocation(0)）：
  // 若有未过期提醒直接投递；若新一轮输入已写入导致提醒略过期，则唤醒后台复核而不静默丢弃
  if (!isFinal) {
    if (!canShowHere) return {};
    const ready = claimReadyReminder(deps.db, row, boundGen);
    if (ready.reminder) return ready;
    const active = loadCoreState(deps.db, row).active;
    if (active?.status === "confirmed" && transcriptPath) {
      if (registerJob(deps.db, row.session_key, { seenBytes: sizeOf(transcriptPath), expectedGen: boundGen })) {
        deps.wake();
      }
    }
    return {};
  }

  // 整轮交付终态：检查是否需要等待后台分析
  if (!transcriptPath) return {};

  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? Bun.sleep;
  const deadline = now() + resolved.observer.waitMs;

  // 若已有未过期的已确认提醒且当前轮次没有新活动，直接投递；否则登记新待办并拉起后台
  const existing = loadCoreState(deps.db, row).active;
  const alreadyFresh = existing?.status === "confirmed" && row.latest_order <= existing.progressOrder;
  if (!alreadyFresh) {
    const clue = input.lastAssistantMessage?.trim() || null;
    if (!registerJob(deps.db, row.session_key, { clue, seenBytes: sizeOf(transcriptPath), expectedGen: boundGen })) {
      return {};
    }
    deps.wake();
  }

  // 非交互模式（例如 Antigravity -p 或未知模式）：已唤醒后台写入 Inbox，此处不阻塞也不注入提醒
  if (!canShowHere) return {};

  let out = claimReadyReminder(deps.db, row, boundGen);
  while (!out.reminder && isPending(getJob(deps.db, row.session_key)) && now() < deadline) {
    const stepMs = Math.min(pollIntervalMs, Math.max(1, deadline - now()));
    await sleep(stepMs);
    if (!pullProgress(deps.db, client, row, transcriptPath, boundGen)) return {};
    out = claimReadyReminder(deps.db, row, boundGen);
  }

  if (!out.reminder && !isPending(getJob(deps.db, row.session_key))) {
    if (!pullProgress(deps.db, client, row, transcriptPath, boundGen)) return {};
    out = claimReadyReminder(deps.db, row, boundGen);
  }

  return out;
}
