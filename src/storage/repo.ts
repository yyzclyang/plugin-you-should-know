import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { normalizeRoot, type Client, type Protocol } from "../config";
import { tx } from "./sqlite";

export type SwitchState = "enabled" | "disabled";
export type ObservationStatus = "candidate" | "confirmed" | "shown" | "withdrawn";

export interface SwitchResolution {
  enabled: boolean;
  source: "project" | "global" | "default";
}

export interface SessionRow {
  session_key: string;
  client: Client;
  root: string;
  session_id: string;
  transcript_path: string | null;
  cursor: number;
  cursor_lines: number;
  latest_order: number;
  file_gen: number;
  turn_id: string | null;
  clue: string | null;
  last_observe_order: number | null;
  last_attempt_at: number | null;
  seen_at: number;
}

export interface ObservationRow {
  id: string;
  session_key: string;
  status: ObservationStatus;
  category: "claimConflict" | "tradeoff" | "execution";
  subject: string;
  headline: string;
  explanation: string;
  impact: string;
  evidence_json: string;
  fingerprint: string;
  progress_order: number;
  confirm_tries: number;
  created_at: number;
  shown_at: number | null;
}

export interface JobRow {
  session_key: string;
  version: number;
  done_version: number;
  file_gen: number;
  clue: string | null;
  seen_bytes: number | null;
  created_at: number;
}

export interface CheckRow {
  id: number;
  session_key: string;
  stage: string;
  protocol: string;
  model: string;
  outcome: string;
  detail: string | null;
  duration_ms: number;
  usage_json: string | null;
  started_at: number;
}

export interface DiagnosticRow {
  id: number;
  source: string;
  message: string;
  at: number;
}

export const sessionKeyOf = (client: Client, root: string, sessionId: string): string =>
  `${client}|${normalizeRoot(root)}|${sessionId}`;

// ---------- 三态启停（全局默认 + 项目显式覆盖/继承） ----------

export function getClientGlobal(db: Database, client: Client): boolean | null {
  const row = db.query("SELECT enabled FROM client_globals WHERE client = ?").get(client) as { enabled: number } | null;
  return row ? row.enabled === 1 : null;
}

export function setClientGlobal(db: Database, client: Client, enabled: boolean): void {
  db.query(
    `INSERT INTO client_globals (client, enabled, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (client) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at`,
  ).run(client, enabled ? 1 : 0, Date.now());
}

export function getProjectSwitch(db: Database, root: string, client: Client): SwitchState | null {
  const row = db
    .query("SELECT state FROM project_switches WHERE root = ? AND client = ?")
    .get(normalizeRoot(root), client) as { state: SwitchState } | null;
  return row?.state ?? null;
}

export function setProjectSwitch(db: Database, root: string, client: Client, state: SwitchState): void {
  db.query(
    `INSERT INTO project_switches (root, client, state, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (root, client) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at`,
  ).run(normalizeRoot(root), client, state, Date.now());
}

export function clearProjectSwitch(db: Database, root: string, client: Client): void {
  db.query("DELETE FROM project_switches WHERE root = ? AND client = ?").run(normalizeRoot(root), client);
}

export function effectiveSwitch(db: Database, root: string, client: Client): SwitchResolution {
  const proj = getProjectSwitch(db, root, client);
  if (proj !== null) return { enabled: proj === "enabled", source: "project" };
  const glob = getClientGlobal(db, client);
  if (glob !== null) return { enabled: glob, source: "global" };
  return { enabled: false, source: "default" };
}

// ---------- 会话 ----------

function invalidatePendingState(db: Database, sessionKey: string): void {
  db.query(
    `UPDATE observations
     SET status = 'withdrawn'
     WHERE session_key = ? AND status IN ('candidate', 'confirmed')`,
  ).run(sessionKey);
  db.query("UPDATE jobs SET clue = NULL, seen_bytes = NULL WHERE session_key = ?").run(sessionKey);
}

export function touchSession(
  db: Database,
  s: { client: Client; root: string; sessionId: string; transcriptPath: string | null },
): SessionRow {
  const normRoot = normalizeRoot(s.root);
  const key = sessionKeyOf(s.client, normRoot, s.sessionId);
  return tx(db, () => {
    const existing = getSession(db, key);
    const pathReplaced =
      !!existing?.transcript_path && !!s.transcriptPath && existing.transcript_path !== s.transcriptPath;
    if (pathReplaced) {
      // 会话记录路径被替换为新文件：递增 file_gen、重置游标与观察进度，并作废旧待投递提醒与待办缓存
      db.query(
        `UPDATE sessions
         SET transcript_path = ?, file_gen = file_gen + 1, cursor = 0, cursor_lines = 0,
             latest_order = 0, last_observe_order = NULL, turn_id = NULL, clue = NULL, seen_at = ?
         WHERE session_key = ?`,
      ).run(s.transcriptPath, Date.now(), key);
      invalidatePendingState(db, key);
      return getSession(db, key)!;
    }
    db.query(
      `INSERT INTO sessions (session_key, client, root, session_id, transcript_path, seen_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (session_key) DO UPDATE SET
         seen_at = excluded.seen_at,
         transcript_path = COALESCE(excluded.transcript_path, sessions.transcript_path)`,
    ).run(key, s.client, normRoot, s.sessionId, s.transcriptPath, Date.now());
    return getSession(db, key)!;
  });
}

export const getSession = (db: Database, sessionKey: string): SessionRow | null =>
  db.query("SELECT * FROM sessions WHERE session_key = ?").get(sessionKey) as SessionRow | null;

export const findSession = (db: Database, client: Client, sessionId: string, root?: string): SessionRow | null => {
  if (root) {
    return getSession(db, sessionKeyOf(client, normalizeRoot(root), sessionId));
  }
  return db
    .query("SELECT * FROM sessions WHERE client = ? AND session_id = ? ORDER BY seen_at DESC LIMIT 1")
    .get(client, sessionId) as SessionRow | null;
};

export function setProgress(
  db: Database,
  sessionKey: string,
  p: {
    cursor: number;
    cursorLines: number;
    latestOrder: number;
    turnId?: string | null;
    clue?: string | null;
    reset?: boolean;
    expectedGen?: number;
  },
): SessionRow | null {
  return tx(db, () => {
    const cur = getSession(db, sessionKey);
    if (!cur) return null;
    const gen = p.expectedGen ?? cur.file_gen;
    if (cur.file_gen !== gen) return cur;
    if (p.reset) {
      // 文件截断重置：递增 file_gen、重置 last_observe_order 并作废旧代次待投递提醒
      const res = db
        .query(
          `UPDATE sessions
           SET file_gen = file_gen + 1, cursor = ?, cursor_lines = ?, latest_order = ?,
               last_observe_order = NULL, turn_id = COALESCE(?, turn_id), clue = ?
           WHERE session_key = ? AND file_gen = ?`,
        )
        .run(p.cursor, p.cursorLines, p.latestOrder, p.turnId ?? null, p.clue ?? null, sessionKey, gen);
      if (res.changes > 0) invalidatePendingState(db, sessionKey);
    } else {
      // 并发钩子按同一 file_gen 条件单调推进，防止旧代次或较早读取的钩子写回旧游标
      db.query(
        `UPDATE sessions
         SET cursor = MAX(cursor, ?),
             cursor_lines = MAX(cursor_lines, ?),
             latest_order = MAX(latest_order, ?),
             turn_id = COALESCE(?, turn_id),
             clue = COALESCE(?, clue)
         WHERE session_key = ? AND file_gen = ?`,
      ).run(p.cursor, p.cursorLines, p.latestOrder, p.turnId ?? null, p.clue ?? null, sessionKey, gen);
    }
    return getSession(db, sessionKey);
  });
}

export function updateObserveMeta(
  db: Database,
  sessionKey: string,
  meta: { lastObserveOrder?: number | null; lastAttemptAt?: number | null },
): void {
  db.query(
    `UPDATE sessions
     SET last_observe_order = COALESCE(?, last_observe_order),
         last_attempt_at = COALESCE(?, last_attempt_at)
     WHERE session_key = ?`,
  ).run(meta.lastObserveOrder ?? null, meta.lastAttemptAt ?? null, sessionKey);
}

// ---------- 观察事项 ----------

export function upsertObservation(db: Database, row: ObservationRow): void {
  db.query(
    `INSERT INTO observations (
       id, session_key, status, category, subject, headline, explanation, impact,
       evidence_json, fingerprint, progress_order, confirm_tries, created_at, shown_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       status = excluded.status,
       headline = excluded.headline,
       explanation = excluded.explanation,
       impact = excluded.impact,
       evidence_json = excluded.evidence_json,
       fingerprint = excluded.fingerprint,
       progress_order = excluded.progress_order,
       confirm_tries = excluded.confirm_tries,
       shown_at = COALESCE(observations.shown_at, excluded.shown_at)`,
  ).run(
    row.id,
    row.session_key,
    row.status,
    row.category,
    row.subject,
    row.headline,
    row.explanation,
    row.impact,
    row.evidence_json,
    row.fingerprint,
    row.progress_order,
    row.confirm_tries,
    row.created_at,
    row.shown_at,
  );
}

export const getObservation = (db: Database, id: string): ObservationRow | null =>
  db.query("SELECT * FROM observations WHERE id = ?").get(id) as ObservationRow | null;

export function listSessionObservations(db: Database, sessionKey: string): ObservationRow[] {
  return db
    .query("SELECT * FROM observations WHERE session_key = ? ORDER BY rowid ASC")
    .all(sessionKey) as ObservationRow[];
}

export function listObservations(
  db: Database,
  opts: { sessionKey?: string; sessionId?: string; statuses?: ObservationStatus[]; limit?: number } = {},
): ObservationRow[] {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (opts.sessionKey) {
    where.push("session_key = ?");
    params.push(opts.sessionKey);
  }
  if (opts.sessionId) {
    // 在 SQL WHERE 层先按会话编号（含独立 manual 检出键）筛选，再应用 LIMIT，避免被全局更新的无关提醒挤出窗口
    where.push("(session_key LIKE ? ESCAPE '\\' OR session_key LIKE ? ESCAPE '\\')");
    const escaped = opts.sessionId.replace(/[\\%_]/g, "\\$&");
    params.push(`%|${escaped}`, `%|${escaped}#manual:%`);
  }
  if (opts.statuses?.length) {
    where.push(`status IN (${opts.statuses.map(() => "?").join(",")})`);
    params.push(...opts.statuses);
  }
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  params.push(opts.limit ?? 30);
  return db
    .query(`SELECT * FROM observations ${clause} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
    .all(...params) as ObservationRow[];
}

// ---------- 待办队列（版本号合并，防止丢失新版本） ----------

export function registerJob(
  db: Database,
  sessionKey: string,
  patch: { clue?: string | null; seenBytes?: number | null; expectedGen?: number } = {},
): JobRow | null {
  const hasClue = "clue" in patch;
  const hasSeen = "seenBytes" in patch;
  return tx(db, () => {
    const sess = getSession(db, sessionKey);
    if (patch.expectedGen !== undefined && (!sess || sess.file_gen !== patch.expectedGen)) {
      return null;
    }
    const gen = sess?.file_gen ?? 0;
    // 绑定记录代次 file_gen，并区分“显式传入（含 null 清空）”与“未传字段（仅同代次同轮挂起时沿用）”
    db.query(
      `INSERT INTO jobs (session_key, version, done_version, file_gen, clue, seen_bytes, created_at)
       VALUES (?, 1, 0, ?, ?, ?, ?)
       ON CONFLICT (session_key) DO UPDATE SET
         version = jobs.version + 1,
         file_gen = excluded.file_gen,
         clue = CASE
           WHEN ? THEN excluded.clue
           WHEN jobs.version > jobs.done_version AND jobs.file_gen = excluded.file_gen THEN jobs.clue
           ELSE NULL
         END,
         seen_bytes = CASE
           WHEN ? THEN excluded.seen_bytes
           WHEN jobs.version > jobs.done_version AND jobs.file_gen = excluded.file_gen THEN jobs.seen_bytes
           ELSE NULL
         END`,
    ).run(sessionKey, gen, patch.clue ?? null, patch.seenBytes ?? null, Date.now(), hasClue ? 1 : 0, hasSeen ? 1 : 0);
    return getJob(db, sessionKey)!;
  });
}

export const getJob = (db: Database, sessionKey: string): JobRow | null =>
  db.query("SELECT * FROM jobs WHERE session_key = ?").get(sessionKey) as JobRow | null;

export const isPending = (job: JobRow | null): boolean => !!job && job.version > job.done_version;

export const pendingJobs = (db: Database): JobRow[] =>
  db.query("SELECT * FROM jobs WHERE version > done_version ORDER BY created_at ASC, session_key ASC").all() as JobRow[];

// 始终保留待办行并单调推进 done_version；当所有待办版本均已完成时清空本轮 clue/seen_bytes
export function finishJob(db: Database, sessionKey: string, claimedVersion: number): void {
  tx(db, () => {
    const job = getJob(db, sessionKey);
    if (!job) return;
    if (job.version > claimedVersion) {
      db.query("UPDATE jobs SET done_version = MAX(done_version, ?) WHERE session_key = ?").run(claimedVersion, sessionKey);
    } else {
      db.query("UPDATE jobs SET done_version = MAX(done_version, ?), clue = NULL, seen_bytes = NULL WHERE session_key = ?").run(
        claimedVersion,
        sessionKey,
      );
    }
  });
}

// ---------- 检查审计与预算 ----------

export function recordCheck(
  db: Database,
  c: {
    sessionKey: string;
    stage: string;
    protocol: Protocol | string;
    model: string;
    outcome: string;
    detail?: string | null;
    durationMs: number;
    usage?: unknown;
  },
): void {
  db.query(
    `INSERT INTO checks (session_key, stage, protocol, model, outcome, detail, duration_ms, usage_json, started_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    c.sessionKey,
    c.stage,
    c.protocol,
    c.model,
    c.outcome,
    c.detail ?? null,
    c.durationMs,
    c.usage ? JSON.stringify(c.usage) : null,
    Date.now() - c.durationMs,
  );
}

export const countChecksSince = (db: Database, sinceMs: number): number =>
  (db.query("SELECT COUNT(*) AS n FROM checks WHERE started_at >= ?").get(sinceMs) as { n: number }).n;

export const recentChecks = (db: Database, limit: number): CheckRow[] =>
  db.query("SELECT * FROM checks ORDER BY id DESC LIMIT ?").all(limit) as CheckRow[];

// ---------- 全局单 Worker 租约 ----------

export const leaseMs = 60_000;

const leaseRow = (db: Database) =>
  db.query("SELECT token, expires_at FROM worker_lease WHERE id = 1").get() as { token: string; expires_at: number } | null;

export const leaseToken = (db: Database): string | null => leaseRow(db)?.token ?? null;

export function acquireLease(db: Database, ttlMs: number = leaseMs, now: number = Date.now()): string | null {
  const token = randomUUID();
  const ok = tx(db, () => {
    db.query(
      `INSERT INTO worker_lease (id, token, expires_at) VALUES (1, ?, ?)
       ON CONFLICT (id) DO UPDATE SET token = excluded.token, expires_at = excluded.expires_at
       WHERE worker_lease.expires_at < ?`,
    ).run(token, now + ttlMs, now);
    return leaseRow(db)?.token === token;
  });
  return ok ? token : null;
}

export function renewLease(db: Database, token: string, ttlMs: number = leaseMs, now: number = Date.now()): boolean {
  return tx(db, () => {
    db.query("UPDATE worker_lease SET expires_at = ? WHERE id = 1 AND token = ?").run(now + ttlMs, token);
    return leaseRow(db)?.token === token;
  });
}

export function releaseLease(db: Database, token: string): void {
  db.query("DELETE FROM worker_lease WHERE id = 1 AND token = ?").run(token);
}

// ---------- 诊断日志（滚动保留最近 200 条） ----------

export function addDiagnostic(db: Database, source: string, message: string): void {
  tx(db, () => {
    db.query("INSERT INTO diagnostics (source, message, at) VALUES (?, ?, ?)").run(source, message.slice(0, 1000), Date.now());
    db.query("DELETE FROM diagnostics WHERE id NOT IN (SELECT id FROM diagnostics ORDER BY id DESC LIMIT 200)").run();
  });
}

export const recentDiagnostics = (db: Database, limit: number): DiagnosticRow[] =>
  db.query("SELECT * FROM diagnostics ORDER BY id DESC LIMIT ?").all(limit) as DiagnosticRow[];
