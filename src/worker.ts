import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { adapters } from "./adapters";
import { dataDir, resolveConfig, YskError } from "./config";
import { defaultSnapshotLimits } from "./core/context";
import { InvalidModelOutputError, type ConversationEvent, type ModelUsage, type ObserverModel } from "./core/contracts";
import { defaultRunSettings, runCheck } from "./core/observer";
import { createProvider } from "./providers";
import { effectiveClientSwitch, loadCoreState, saveCoreState } from "./runtime";
import {
  acquireLease,
  addDiagnostic,
  countChecksSince,
  finishJob,
  getJob,
  getSession,
  leaseMs,
  leaseToken,
  pendingJobs,
  recordCheck,
  releaseLease,
  renewLease,
  type JobRow,
  type SessionRow,
} from "./storage/repo";
import { tx } from "./storage/sqlite";

export interface WorkerDeps {
  db: Database;
  configDir?: string;
  model?: ObserverModel;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  manual?: string[];
  manualTranscripts?: Record<string, string>;
}

export interface WorkerResult {
  reason: "idle" | "busy" | "budget" | "failed";
  processed: number;
  detail?: string;
}

interface StepResult {
  done: boolean;
  stop?: WorkerResult["reason"];
  detail?: string;
}

export async function runWorker(deps: WorkerDeps): Promise<WorkerResult> {
  const token = acquireLease(deps.db, leaseMs);
  if (!token) return { reason: "busy", processed: 0 };

  let processed = 0;
  let note: string | undefined;
  let stop: WorkerResult | null = null;
  const attempted = new Map<string, number>();

  try {
    while (!stop) {
      const jobs = tx(deps.db, () => {
        const left = pendingJobs(deps.db).filter(j => j.version > (attempted.get(j.session_key) ?? 0));
        if (!left.length) releaseLease(deps.db, token);
        return left;
      });
      if (!jobs.length) break;

      for (const { session_key: key } of jobs) {
        // 同一事务原子读取 job 与 session 快照，防止读取间隙发生路径切换导致旧 job.clue 配上新 file_gen
        const snap = tx(deps.db, () => ({ job: getJob(deps.db, key), row: getSession(deps.db, key) }));
        if (!snap.job) continue;
        attempted.set(key, snap.job.version);
        if (!renewLease(deps.db, token, leaseMs)) {
          stop = { reason: "busy", processed };
          break;
        }
        const step = await processJob(snap.job, snap.row, deps, token);
        if (step.detail && step.stop !== "busy") {
          addDiagnostic(deps.db, "worker", step.detail);
          if (deps.manual?.includes(key)) note = step.detail;
        }
        if (step.done) processed++;
        else if (step.stop) {
          stop = { reason: step.stop, processed, detail: step.detail };
          if (step.stop !== "failed") break;
        }
      }
    }
  } finally {
    releaseLease(deps.db, token);
  }

  return stop ? { ...stop, processed } : { reason: "idle", processed, ...(note ? { detail: note } : {}) };
}

async function processJob(job: JobRow, row: SessionRow | null, deps: WorkerDeps, token: string): Promise<StepResult> {
  const { db } = deps;
  const key = job.session_key;
  const claimedVersion = job.version;
  const manual = !!deps.manual?.includes(key);
  if (!row || (!manual && job.file_gen !== row.file_gen)) {
    finishJob(db, key, claimedVersion);
    return { done: true };
  }
  const transcriptPath = (manual ? deps.manualTranscripts?.[key] : undefined) ?? row.transcript_path ?? null;
  if (!transcriptPath || !existsSync(transcriptPath)) {
    finishJob(db, key, claimedVersion);
    return { done: true };
  }
  const expectedGen = row.file_gen;
  const cfgDir = deps.configDir ?? dataDir();

  // 入口复查开关与配置
  if (!manual && !effectiveClientSwitch(db, row.root, row.client).enabled) {
    finishJob(db, key, claimedVersion);
    return { done: true, detail: "项目已关闭，跳过后台检查" };
  }

  const resolved = resolveConfig(row.root, cfgDir);
  if (!deps.model && !resolved.model) {
    finishJob(db, key, claimedVersion);
    return { done: false, detail: "尚未配置观察模型，请先运行 ysk config set" };
  }

  const limit = resolved.observer.maxChecksPerHour;
  if (countChecksSince(db, Date.now() - 3_600_000) >= limit) {
    return { done: false, stop: "budget", detail: `最近一小时的模型请求已达上限 ${limit} 次` };
  }

  const adapter = adapters[row.client];
  const sleep = deps.sleep ?? Bun.sleep;

  const readFileEvents = (): ConversationEvent[] => adapter.read(transcriptPath, key).events;
  const hasClue = (list: ConversationEvent[]) =>
    !!job.clue && list.some(e => e.role === "assistant" && e.content.includes(job.clue!));
  const readEvents = (list: ConversationEvent[] = readFileEvents()): ConversationEvent[] => {
    if (!job.clue || hasClue(list)) return list;
    return [
      ...list,
      {
        id: `hook:final:${claimedVersion}`,
        sessionKey: key,
        turnId: row.turn_id,
        order: Math.max(0, ...list.map(e => e.order)) + 1,
        role: "assistant",
        content: job.clue,
        locator: "hook:last_assistant_message",
      },
    ];
  };

  let events = readFileEvents();
  // 仅当末句尚未落盘（含 clue 未命中，或异步刷盘客户端末尾尚无 assistant）时才短暂等待（最多 500ms），避免每轮白等 1 秒
  const needFlushWait = job.clue
    ? !hasClue(events)
    : !!adapter.waitsForFlush && events.at(-1)?.role !== "assistant";
  if (needFlushWait) {
    for (let i = 0; i < 10; i++) {
      await sleep(50);
      events = readFileEvents();
      if (job.clue ? hasClue(events) : events.at(-1)?.role === "assistant") break;
    }
  }
  events = readEvents(events);

  const protocol = resolved.model?.protocol ?? "openai-chat";
  const modelName = resolved.model?.model ?? "mock";
  const provider = deps.model ?? createProvider(resolved.model!);

  // 每次实际发模型请求前复查：项目开关、租约续租、每小时预算
  const guardedModel: ObserverModel = {
    async judge(request) {
      if (!manual && !effectiveClientSwitch(db, row.root, row.client).enabled) {
        throw new YskError("config", "推理前检测到项目已关闭");
      }
      if (countChecksSince(db, Date.now() - 3_600_000) >= limit) {
        throw new YskError("budget", `最近一小时的模型请求已达上限 ${limit} 次`);
      }
      if (!renewLease(db, token, leaseMs)) {
        throw new YskError("storage", "后台租约已被接管");
      }
      const started = Date.now();
      const log = (outcome: string, detail?: string, usage?: ModelUsage) =>
        recordCheck(db, {
          sessionKey: key,
          stage: request.stage,
          protocol,
          model: modelName,
          outcome,
          detail,
          durationMs: Date.now() - started,
          usage,
        });
      try {
        const res = await provider.judge(request);
        log("ok", undefined, res.usage);
        return res;
      } catch (error) {
        if (error instanceof YskError && error.kind === "oversize") throw error;
        const kind =
          error instanceof YskError
            ? error.kind
            : error instanceof InvalidModelOutputError
              ? "invalid"
              : "network";
        log(kind, String((error as Error)?.message ?? error));
        throw error;
      }
    },
  };

  const now = deps.now ?? Date.now;
  let settings = {
    ...defaultRunSettings,
    confirmMode: resolved.observer.confirmMode,
    language: resolved.observer.language,
    minIntervalMs: manual ? 0 : resolved.observer.minIntervalSec * 1_000,
    timeoutMs: resolved.model?.timeoutMs ?? defaultRunSettings.timeoutMs,
    limits: { ...defaultSnapshotLimits },
  };

  const baseState = loadCoreState(db, row);
  let result = await runCheck({
    sessionKey: key,
    trigger: manual ? "manual" : "turnEnd",
    events,
    state: baseState,
    model: guardedModel,
    now: now(),
    settings,
    nextId: () => Math.random().toString(36).slice(2, 8),
    refreshEvents: readEvents,
  });

  // 超 48 KiB 时基于原始 baseState 将快照上限减半重跑（最多 3 次），不被冷却吞掉
  for (let i = 0; i < 3 && result.error instanceof YskError && result.error.kind === "oversize"; i++) {
    settings = {
      ...settings,
      limits: {
        fragmentChars: Math.max(500, Math.floor(settings.limits.fragmentChars / 2)),
        focusToolResultChars: Math.max(2000, Math.floor(settings.limits.focusToolResultChars / 2)),
        snapshotChars: Math.max(2000, Math.floor(settings.limits.snapshotChars / 2)),
      },
    };
    result = await runCheck({
      sessionKey: key,
      trigger: manual ? "manual" : "turnEnd",
      events,
      state: baseState,
      model: guardedModel,
      now: now(),
      settings,
      nextId: () => Math.random().toString(36).slice(2, 8),
      refreshEvents: readEvents,
    });
  }

  // 提交结果与推进待办版本号必须在同一个事务内核验：租约令牌 + 项目开关仍开启 + 记录代次未被重置
  const committed = tx(db, (): "ok" | "disabled" | "lost-lease" | "stale-gen" => {
    if (leaseToken(db) !== token) return "lost-lease";
    if (!manual && !effectiveClientSwitch(db, row.root, row.client).enabled) {
      finishJob(db, key, claimedVersion);
      return "disabled";
    }
    const fresh = getSession(db, key);
    if (!fresh || fresh.file_gen !== expectedGen) {
      finishJob(db, key, claimedVersion);
      return "stale-gen";
    }
    saveCoreState(db, key, result.state);
    if (!result.error) finishJob(db, key, claimedVersion);
    return "ok";
  });

  if (committed === "lost-lease") return { done: false, stop: "busy" };
  if (committed === "disabled") return { done: true, detail: "推理期间项目已关闭，放弃结果" };
  if (committed === "stale-gen") return { done: true, detail: "推理期间会话记录已重置，放弃旧代次结果" };

  if (!result.error) return { done: true };
  if (result.error instanceof YskError && result.error.kind === "budget") {
    return { done: false, stop: "budget", detail: result.error.message };
  }
  return { done: false, stop: "failed", detail: `检查未完成：${(result.error as Error).message}` };
}
