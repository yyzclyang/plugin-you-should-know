import { z } from "zod";

export type SourceRole = "user" | "assistant" | "toolCall" | "toolResult";
export type ClaimCategory = "claimConflict" | "tradeoff" | "execution";
export type EmptyReason = "noRelevance" | "noImpact" | "userAware" | "weakEvidence" | "inProgress" | "alreadyReminded";
export type WithdrawnCause = "resolved" | "disclosed" | "accepted" | "unfounded";
export type MatterStatus = "candidate" | "confirmed" | "shown" | "withdrawn";

export const roleLabels: Record<SourceRole, string> = {
  user: "用户",
  assistant: "助手",
  toolCall: "工具调用",
  toolResult: "工具结果",
};

export const categoryLabels: Record<ClaimCategory, string> = {
  claimConflict: "声明冲突",
  tradeoff: "约束偏离/取舍",
  execution: "执行事实/遗漏",
};

export const statusLabels: Record<MatterStatus, string> = {
  candidate: "待复查",
  confirmed: "已确认",
  shown: "已展示",
  withdrawn: "已撤回",
};

export interface ConversationEvent {
  id: string;
  sessionKey: string;
  turnId: string | null;
  order: number;
  role: SourceRole;
  content: string;
  locator: string;
  toolCallId?: string;
  toolName?: string;
}

export interface SnapshotFragment {
  eventId: string;
  role: SourceRole;
  order: number;
  turnId: string | null;
  start: number;
  text: string;
  contentChars: number;
  locator: string;
  toolCallId?: string;
  toolName?: string;
}

export interface OmittedRange {
  fromOrder: number;
  toOrder: number;
  count: number;
}

export interface ObservationSnapshot {
  snapshotId: string;
  sessionKey: string;
  turnId: string | null;
  progressOrder: number;
  goalEventId: string | null;
  finalReplyEventId: string | null;
  fragments: SnapshotFragment[];
  omitted: OmittedRange[];
  history: Matter[];
  candidate: Matter | null;
}

export interface EvidenceRef {
  eventId: string;
  quote: string;
}

export interface EvidenceAnchor extends EvidenceRef {
  role: SourceRole;
  order: number;
  locator: string;
}

export interface ParsedCandidate {
  category: ClaimCategory;
  subject: string;
  headline: string;
  explanation: string;
  impact: string;
  evidence: EvidenceRef[];
}

export type Observation = { finding: null; reason: EmptyReason } | { finding: ParsedCandidate };

export type Confirmation =
  | { verdict: "confirmed"; evidence: EvidenceRef[]; reason: string }
  | { verdict: "deferred"; reason: string }
  | { verdict: "withdrawn"; cause: WithdrawnCause; reason: string };

export interface Matter {
  id: string;
  sessionKey: string;
  status: MatterStatus;
  category: ClaimCategory;
  subject: string;
  headline: string;
  explanation: string;
  impact: string;
  evidence: EvidenceAnchor[];
  progressOrder: number;
  confirmTries: number;
  createdAt: number;
  shownAt: number | null;
}

export interface SessionCoreState {
  sessionKey: string;
  active: Matter | null; // candidate | confirmed
  history: Matter[]; // shown | withdrawn
  lastObserveOrder: number | null;
  lastAttemptAt: number | null;
}

export function emptyCoreState(sessionKey: string): SessionCoreState {
  return {
    sessionKey,
    active: null,
    history: [],
    lastObserveOrder: null,
    lastAttemptAt: null,
  };
}

export interface ModelUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
}

export interface ModelRequest {
  stage: "observe" | "confirm";
  system: string;
  user: string;
  maxOutputTokens: number;
  timeoutMs: number;
}

export interface ModelResponse {
  output: unknown;
  usage?: ModelUsage;
}

export interface ObserverModel {
  judge(request: ModelRequest): Promise<ModelResponse>;
}

// 禁止模型输出夹带终端控制字符
const controlChars = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/;
const cleanText = (max: number) => z.string().min(1).max(max).refine(s => !controlChars.test(s), "含有控制字符");
const evidenceRefSchema = z.object({
  eventId: z.string().min(1).max(200),
  quote: z.string().min(1).max(500),
});

const emptyReasons = ["noRelevance", "noImpact", "userAware", "weakEvidence", "inProgress", "alreadyReminded"] as const;

export const observeEmptySchema = z.object({
  finding: z.null(),
  reason: z.enum(emptyReasons),
});

export const observeCandidateSchema = z.object({
  finding: z.object({
    category: z.enum(["claimConflict", "tradeoff", "execution"]),
    subject: cleanText(200),
    headline: cleanText(160),
    explanation: cleanText(800),
    impact: cleanText(500),
    evidence: z.array(evidenceRefSchema).min(1).max(4),
  }),
});

export const confirmResultSchema = z.discriminatedUnion("verdict", [
  z.object({
    verdict: z.literal("confirmed"),
    evidence: z.array(evidenceRefSchema).min(1).max(4),
    reason: cleanText(500),
  }),
  z.object({
    verdict: z.literal("deferred"),
    reason: cleanText(500),
  }),
  z.object({
    verdict: z.literal("withdrawn"),
    cause: z.enum(["resolved", "disclosed", "accepted", "unfounded"]),
    reason: cleanText(500),
  }),
]);

export class InvalidModelOutputError extends Error {
  readonly kind = "invalid" as const;
  constructor(readonly issues: string[]) {
    super(`模型输出无效：${issues.join("；")}`);
    this.name = "InvalidModelOutputError";
  }
}

function parseSchema<S extends z.ZodType>(schema: S, output: unknown): z.output<S> {
  const parsed = schema.safeParse(output);
  if (!parsed.success) {
    throw new InvalidModelOutputError(parsed.error.issues.map(i => `${i.path.join(".") || "输出"}：${i.message}`));
  }
  return parsed.data;
}

export function parseObserveResult(output: unknown): Observation {
  const isEmpty = typeof output === "object" && output !== null && "finding" in output && output.finding === null;
  return parseSchema(isEmpty ? observeEmptySchema : observeCandidateSchema, output);
}

export function parseConfirmResult(output: unknown): Confirmation {
  return parseSchema(confirmResultSchema, output);
}
