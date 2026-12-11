import type { ConfirmMode } from "../config";
import confirmPrompt from "../prompts/confirm.md" with { type: "text" };
import observePrompt from "../prompts/observe.md" with { type: "text" };
import {
  InvalidModelOutputError,
  parseConfirmResult,
  parseObserveResult,
  type Confirmation,
  type ConversationEvent,
  type EvidenceAnchor,
  type Matter,
  type ModelResponse,
  type ModelUsage,
  type ObservationSnapshot,
  type ObserverModel,
  type SessionCoreState,
} from "./contracts";
import { buildObservationSnapshot, defaultSnapshotLimits, eventsOfSession, renderSnapshot, type SnapshotLimits } from "./context";
import { findSameMatter } from "./dedup";
import { validateEvidence, type EvidenceCheck } from "./evidence";
import { decideCheck, type CheckTrigger, type ScheduleDecision } from "./scheduler";

export interface RunCheckSettings {
  confirmMode: ConfirmMode;
  language: string;
  minIntervalMs: number;
  timeoutMs: number;
  maxOutputTokens: number;
  limits: SnapshotLimits;
}

export const defaultRunSettings: RunCheckSettings = {
  confirmMode: "single",
  language: "auto",
  minIntervalMs: 0,
  timeoutMs: 15_000,
  maxOutputTokens: 2_048,
  limits: defaultSnapshotLimits,
};

export interface CheckInput {
  sessionKey: string;
  trigger: CheckTrigger;
  events: ConversationEvent[];
  state: SessionCoreState;
  model: ObserverModel;
  now: number;
  settings: RunCheckSettings;
  nextId: () => string;
  refreshEvents?: () => ConversationEvent[];
}

export interface StageRecord {
  stage: "observe" | "confirm";
  snapshotId: string;
  progressOrder: number;
  outcome: "empty" | "candidate" | "duplicate" | "confirmed" | "deferred" | "withdrawn" | "stale" | "failed";
  reason?: string;
  usage?: ModelUsage;
}

export interface CheckResult {
  decision: ScheduleDecision;
  stages: StageRecord[];
  state: SessionCoreState;
  error?: unknown;
}

const maxStages = 3;
const maxConfirmAttempts = 2;

interface Run {
  input: CheckInput;
  state: SessionCoreState;
  events: ConversationEvent[];
  stages: StageRecord[];
  error?: unknown;
}

type Head = Pick<StageRecord, "stage" | "snapshotId" | "progressOrder">;

export async function runCheck(input: CheckInput): Promise<CheckResult> {
  const r: Run = { input, state: input.state, events: input.events, stages: [] };
  let decision: ScheduleDecision = { action: "skip", reason: "noNewActivity" };

  let observedOnce = false;
  for (let i = 0; i < maxStages && !r.error; i++) {
    r.events = currentEvents(r);
    decision = decideCheck({
      trigger: r.input.trigger,
      now: r.input.now,
      active: r.state.active,
      latestOrder: latestOrder(r.events),
      lastObserveOrder: r.state.lastObserveOrder,
      lastAttemptAt: r.state.lastAttemptAt,
      minIntervalMs: r.input.settings.minIntervalMs,
    });
    if (decision.action === "skip") break;
    if (decision.action === "observe") {
      if (observedOnce) break;
      observedOnce = true;
      await observeStage(r);
      // 单阶段模式下若直接产出 confirmed 则结束本次检查
      if (r.input.settings.confirmMode === "single") break;
    } else {
      if (!(await confirmStage(r))) break;
    }
  }

  return { decision, stages: r.stages, state: r.state, error: r.error };
}

const latestEvent = (events: ConversationEvent[]) =>
  events.reduce<ConversationEvent | undefined>((a, e) => (!a || e.order > a.order ? e : a), undefined);
const latestOrder = (events: ConversationEvent[]) => latestEvent(events)?.order ?? 0;
const currentEvents = (r: Run) => eventsOfSession(r.input.sessionKey, r.input.refreshEvents?.() ?? r.events);

function snapshotOf(r: Run, extra: { history?: Matter[]; candidate?: Matter | null }): ObservationSnapshot {
  return buildObservationSnapshot({
    sessionKey: r.input.sessionKey,
    turnId: latestEvent(r.events)?.turnId ?? null,
    events: r.events,
    limits: r.input.settings.limits,
    ...extra,
  });
}

const headOf = (stage: "observe" | "confirm", s: ObservationSnapshot): Head => ({
  stage,
  snapshotId: s.snapshotId,
  progressOrder: s.progressOrder,
});

function fail(r: Run, h: Head, error: unknown): null {
  r.stages.push({ ...h, outcome: "failed" });
  r.error = error;
  return null;
}

function accept<T>(r: Run, h: Head, fn: () => T): T | null {
  try {
    return fn();
  } catch (error) {
    return fail(r, h, error);
  }
}

function unwrapEvidence(check: EvidenceCheck): EvidenceAnchor[] {
  if ("problems" in check) throw new InvalidModelOutputError(check.problems);
  return check.anchors;
}

async function callModel(r: Run, h: Head, snapshot: ObservationSnapshot, system: string): Promise<ModelResponse | null> {
  const prevAttemptAt = r.state.lastAttemptAt;
  r.state = { ...r.state, lastAttemptAt: r.input.now };
  try {
    return await r.input.model.judge({
      stage: h.stage,
      system,
      user: renderSnapshot(snapshot, r.input.settings.language),
      maxOutputTokens: r.input.settings.maxOutputTokens,
      timeoutMs: r.input.settings.timeoutMs,
    });
  } catch (error) {
    // 本地 48 KiB 拦截并未真正发起模型请求，不得推进冷却计时，否则同轮缩减重试会被 120s 冷却吞掉
    if ((error as { kind?: string })?.kind === "oversize") {
      r.state = { ...r.state, lastAttemptAt: prevAttemptAt };
    }
    return fail(r, h, error);
  }
}

async function observeStage(r: Run): Promise<void> {
  const snapshot = snapshotOf(r, { history: r.state.history });
  const h = headOf("observe", snapshot);
  const res = await callModel(r, h, snapshot, observePrompt);
  if (!res) return;

  const parsed = accept(r, h, () => parseObserveResult(res.output));
  if (!parsed) return;

  const observed: SessionCoreState = { ...r.state, lastObserveOrder: snapshot.progressOrder };
  if (parsed.finding === null) {
    r.state = observed;
    r.stages.push({ ...h, outcome: "empty", reason: parsed.reason, usage: res.usage });
    return;
  }

  const { evidence, ...fields } = parsed.finding;
  const anchors = accept(r, h, () => unwrapEvidence(validateEvidence(snapshot, fields.category, evidence)));
  if (!anchors) return;

  const prior = findSameMatter(r.state, { ...fields, evidence: anchors });
  if (prior) {
    r.state = observed;
    r.stages.push({ ...h, outcome: "duplicate", reason: "alreadyReminded", usage: res.usage });
    return;
  }

  const isSingle = r.input.settings.confirmMode === "single";
  const matter: Matter = {
    id: r.input.nextId(),
    sessionKey: r.input.sessionKey,
    status: isSingle ? "confirmed" : "candidate",
    ...fields,
    evidence: anchors,
    progressOrder: snapshot.progressOrder,
    confirmTries: 0,
    createdAt: r.input.now,
    shownAt: null,
  };
  r.state = { ...observed, active: matter };
  r.stages.push({ ...h, outcome: isSingle ? "confirmed" : "candidate", usage: res.usage });
}

async function confirmStage(r: Run): Promise<boolean> {
  for (let attempt = 1; ; attempt++) {
    const m = r.state.active!;
    r.events = currentEvents(r);
    const snapshot = snapshotOf(r, { candidate: m });
    const h = headOf("confirm", snapshot);
    const res = await callModel(r, h, snapshot, confirmPrompt);
    if (!res) return true;

    const parsed = accept(r, h, () => parseConfirmResult(res.output));
    if (!parsed) return true;

    const anchors =
      parsed.verdict === "confirmed"
        ? accept(r, h, () => unwrapEvidence(validateEvidence(snapshot, m.category, parsed.evidence, m.evidence.map(a => a.eventId))))
        : m.evidence;
    if (!anchors) return true;

    let finalVerdict: Confirmation = parsed;
    let settled = true;
    if (parsed.verdict === "confirmed" && latestOrder(currentEvents(r)) > snapshot.progressOrder) {
      r.stages.push({ ...h, outcome: "stale", reason: parsed.reason, usage: res.usage });
      if (attempt < maxConfirmAttempts) continue;
      finalVerdict = { verdict: "deferred", reason: "复查期间出现新活动，待下次再判" };
      settled = false;
    }

    const updated: Matter = { ...m, evidence: anchors, progressOrder: snapshot.progressOrder, confirmTries: m.confirmTries + 1 };
    if (finalVerdict.verdict === "withdrawn") {
      r.state = { ...r.state, active: null, history: [...r.state.history, { ...updated, status: "withdrawn" }] };
    } else if (finalVerdict.verdict === "deferred") {
      r.state = { ...r.state, active: { ...updated, status: "candidate" } };
    } else {
      r.state = { ...r.state, active: { ...updated, status: "confirmed" } };
    }

    r.stages.push({
      ...h,
      outcome: finalVerdict.verdict,
      reason: finalVerdict.verdict === "withdrawn" ? finalVerdict.cause : finalVerdict.reason,
      usage: res.usage,
    });
    return settled;
  }
}
