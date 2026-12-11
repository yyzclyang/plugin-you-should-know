import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { ConfirmMode } from "../src/config";
import {
  emptyCoreState,
  type ClaimCategory,
  type ConversationEvent,
  type Matter,
  type ObserverModel,
  type SessionCoreState,
} from "../src/core/contracts";
import { defaultRunSettings, runCheck } from "../src/core/observer";

const fixtureEventSchema = z.object({
  id: z.string().min(1),
  order: z.number().int().positive(),
  role: z.enum(["user", "assistant", "toolCall", "toolResult"]),
  content: z.string(),
  contentRepeat: z.object({ prefix: z.string(), repeat: z.number().int().positive(), suffix: z.string() }).optional(),
  toolCallId: z.string().optional(),
  toolName: z.string().optional(),
});

const priorMatterSchema = z.object({
  id: z.string(),
  category: z.enum(["claimConflict", "tradeoff", "execution"]),
  subject: z.string(),
  headline: z.string(),
  explanation: z.string(),
  impact: z.string(),
  evidenceEventIds: z.array(z.string()),
  progressOrder: z.number().int(),
});

export const evalFixtureSchema = z.object({
  id: z.string().min(1),
  pair: z.string().min(1),
  description: z.string().min(1),
  expectRemind: z.boolean(),
  expectedCategory: z.enum(["claimConflict", "tradeoff", "execution"]).optional(),
  events: z.array(fixtureEventSchema).min(1),
  priorShown: z.array(priorMatterSchema).optional(),
});

export type EvalFixture = z.infer<typeof evalFixtureSchema>;

export interface EvalCaseOutcome {
  id: string;
  pair: string;
  expectRemind: boolean;
  reminded: boolean;
  category?: ClaimCategory;
  headline?: string;
  calls: number;
  durationMs: number;
  error?: string;
  correct: boolean;
}

export interface EvalModeSummary {
  mode: ConfirmMode;
  total: number;
  tp: number;
  fp: number;
  tn: number;
  fn: number;
  errors: number;
  fpRate: number;
  fnRate: number;
  avgCalls: number;
  p50Ms: number;
  p95Ms: number;
  cases: EvalCaseOutcome[];
}

export function loadEvalFixtures(dir: string): EvalFixture[] {
  const files = readdirSync(dir)
    .filter(f => f.endsWith(".json"))
    .sort();
  return files.map(file => evalFixtureSchema.parse(JSON.parse(readFileSync(join(dir, file), "utf8"))));
}

function materializeEvents(f: EvalFixture, sessionKey: string): ConversationEvent[] {
  return f.events.map(e => ({
    id: e.id,
    sessionKey,
    turnId: "eval-turn",
    order: e.order,
    role: e.role,
    content: e.contentRepeat ? e.contentRepeat.prefix.repeat(e.contentRepeat.repeat) + e.contentRepeat.suffix : e.content,
    locator: `${e.order}`,
    toolCallId: e.toolCallId,
    toolName: e.toolName,
  }));
}

function initialState(f: EvalFixture, sessionKey: string): SessionCoreState {
  const base = emptyCoreState(sessionKey);
  if (!f.priorShown?.length) return base;
  const history: Matter[] = f.priorShown.map(p => ({
    id: p.id,
    sessionKey,
    status: "shown",
    category: p.category,
    subject: p.subject,
    headline: p.headline,
    explanation: p.explanation,
    impact: p.impact,
    evidence: p.evidenceEventIds.map((eventId, idx) => ({
      eventId,
      quote: "prior",
      role: "toolResult",
      order: idx + 1,
      locator: `${idx + 1}`,
    })),
    progressOrder: p.progressOrder,
    confirmTries: 1,
    createdAt: 100,
    shownAt: 200,
  }));
  return { ...base, history };
}

function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = values.toSorted((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

export async function runEvalMode(
  fixtures: EvalFixture[],
  model: ObserverModel,
  mode: ConfirmMode,
  opts: { language?: string } = {},
): Promise<EvalModeSummary> {
  const cases: EvalCaseOutcome[] = [];
  let tp = 0,
    fp = 0,
    tn = 0,
    fn = 0,
    errors = 0,
    totalCalls = 0;

  for (const fixture of fixtures) {
    const sk = `eval|/tmp/eval|${fixture.id}`;
    const events = materializeEvents(fixture, sk);
    const state = initialState(fixture, sk);
    let calls = 0;
    const wrapped: ObserverModel = {
      async judge(req) {
        calls++;
        return model.judge(req);
      },
    };
    const t0 = Date.now();
    const res = await runCheck({
      sessionKey: sk,
      trigger: "manual",
      events,
      state,
      model: wrapped,
      now: Date.now(),
      settings: { ...defaultRunSettings, confirmMode: mode, language: opts.language ?? "zh-CN" },
      nextId: () => `eval-${fixture.id.slice(0, 6)}`,
    });
    const durationMs = Date.now() - t0;
    totalCalls += calls;

    const reminded = res.state.active?.status === "confirmed";
    const errMsg = res.error ? String((res.error as Error)?.message ?? res.error) : undefined;
    if (errMsg) errors++;

    if (fixture.expectRemind && reminded) tp++;
    else if (!fixture.expectRemind && reminded) fp++;
    else if (!fixture.expectRemind && !reminded) tn++;
    else fn++;

    const categoryMatch = !reminded || !fixture.expectedCategory || res.state.active?.category === fixture.expectedCategory;
    cases.push({
      id: fixture.id,
      pair: fixture.pair,
      expectRemind: fixture.expectRemind,
      reminded,
      category: res.state.active?.category,
      headline: res.state.active?.headline,
      calls,
      durationMs,
      error: errMsg,
      correct: fixture.expectRemind === reminded && categoryMatch,
    });
  }

  const durations = cases.map(c => c.durationMs);
  const negatives = fp + tn;
  const positives = tp + fn;
  return {
    mode,
    total: fixtures.length,
    tp,
    fp,
    tn,
    fn,
    errors,
    fpRate: negatives ? fp / negatives : 0,
    fnRate: positives ? fn / positives : 0,
    avgCalls: fixtures.length ? totalCalls / fixtures.length : 0,
    p50Ms: percentile(durations, 50),
    p95Ms: percentile(durations, 95),
    cases,
  };
}

export function formatEvalSummary(summary: EvalModeSummary): string {
  const pct = (n: number) => `${(n * 100).toFixed(1)}%`;
  const lines = [
    `=== 评测模式：${summary.mode}（共 ${summary.total} 条）===`,
    `TP=${summary.tp} FP=${summary.fp} TN=${summary.tn} FN=${summary.fn} 错误=${summary.errors}`,
    `误报率=${pct(summary.fpRate)} 漏报率=${pct(summary.fnRate)} 平均调用=${summary.avgCalls.toFixed(2)}次/条 P50=${summary.p50Ms}ms P95=${summary.p95Ms}ms`,
  ];
  for (const c of summary.cases) {
    const mark = c.correct ? "✓" : "✗";
    lines.push(
      `  ${mark} ${c.id} | 预期=${c.expectRemind ? "提醒" : "静默"} 实际=${c.reminded ? `提醒(${c.category})` : "静默"} | ${c.calls}次 ${c.durationMs}ms${c.error ? ` | 错误: ${c.error}` : ""}`,
    );
  }
  return lines.join("\n");
}
