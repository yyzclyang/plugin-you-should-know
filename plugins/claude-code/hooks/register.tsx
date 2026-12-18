import { buildObservationPrompt } from "./prompt";

// ---------- Types ----------

type ReminderTag = "alert" | "knowledge";
type TopicScope = "global" | "project";

interface SeenEntry {
  topic: string;
  at: string;
}

interface GlobalStore {
  version: number;
  known: string[];
  interests: string[];
}

interface ProjectStore {
  version: number;
  projectName: string;
  enabled: { claude: boolean; codex: boolean };
  toggleEpoch: { claude: number; codex: number };
  known: string[];
  seen: SeenEntry[];
  memories: string[];
}

interface ProjectContext {
  projectId: string;
  projectName: string;
  commonDir: string;
}

interface ReminderItem {
  id: number;
  tag: ReminderTag;
  topic: string;
  scope: TopicScope;
  title: string;
  body: string;
  detail: string;
  createdAt: string;
  expanded: boolean;
  closed: boolean;
  feedback: string | null;
}

interface MemoryListEntry {
  num: number;
  bucket: "global_known" | "global_interests" | "project_known" | "project_memories";
  text: string;
}

interface PendingForget {
  num: number;
  bucket: MemoryListEntry["bucket"];
  text: string;
  projectId: string | null;
  expiresAt: number;
}

interface UsageInfo {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
}

interface LastStatus {
  kind: "idle" | "silent" | "shown" | "stale" | "error" | "skipped";
  reason: string;
  at: string;
  usage?: UsageInfo;
}

interface SessionRuntime {
  sessionId: string;
  cwd: string;
  completedTurns: number;
  totalAnswers: number;
  seenTurnIds: string[];
  running: boolean;
  runId: number;
  runStartedAt: number;
  nextReminderId: number;
  activeReminder: ReminderItem | null;
  pendingReminder: ReminderItem | null;
  history: ReminderItem[];
  lastStatus: LastStatus;
  lastMemoryList: MemoryListEntry[];
  lastMemoryProjectId: string | null;
  pendingForget: PendingForget | null;
}

interface ParsedObservation {
  reminder: {
    tag: ReminderTag;
    topic: string;
    scope: TopicScope;
    title: string;
    body: string;
    detail: string;
  } | null;
  reminderSkipReason: string | null;
  memory: { text: string; replace?: number } | null;
  memorySkipReason: string | null;
}

// ---------- Constants & Session State ----------

const CLIENT_KEY = "claude" as const;
const MAX_MEMORIES = 30;
const MAX_MEMORY_CHARS = 100;
const MAX_HISTORY = 30;
const MAX_INTERESTS = 50;
const SEEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const RUN_TIMEOUT_MS = 120_000;
const FORGET_TTL_MS = 5 * 60 * 1000;

function createEmptySession(sessionId = "", cwd = ""): SessionRuntime {
  return {
    sessionId,
    cwd,
    completedTurns: 0,
    totalAnswers: 0,
    seenTurnIds: [],
    running: false,
    runId: 0,
    runStartedAt: 0,
    nextReminderId: 1,
    activeReminder: null,
    pendingReminder: null,
    history: [],
    lastStatus: { kind: "idle", reason: "尚未触发检查", at: "" },
    lastMemoryList: [],
    lastMemoryProjectId: null,
    pendingForget: null,
  };
}

let session: SessionRuntime = createEmptySession();

// ---------- Text Sanitization, Validation & Normalization ----------

export function stripControlChars(input: string, allowNewlines = false): string {
  // Remove ANSI CSI / OSC escape sequences first
  let s = input
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
  if (allowNewlines) {
    s = s.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    s = s.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "");
  } else {
    s = s.replace(/[\x00-\x1f\x7f-\x9f]/g, " ").replace(/\s+/g, " ");
  }
  return s.trim();
}

const SECRET_PATTERNS: RegExp[] = [
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}\b/i,
  /\b(?:api[_-]?key|access[_-]?token|secret[_-]?key|client[_-]?secret|password|passwd)\s*[:=]\s*['"]?[A-Za-z0-9/_+=.-]{12,}/i,
];

const LOCAL_PATH_PATTERN = /(?:\/Users\/|\/home\/|\/private\/|\/var\/|\/tmp\/|[A-Za-z]:\\|~\/)/;

export function containsSensitiveContent(text: string): boolean {
  for (const re of SECRET_PATTERNS) {
    if (re.test(text)) return true;
  }
  return false;
}

export function isSafeForGlobal(text: string): boolean {
  if (!text || containsSensitiveContent(text)) return false;
  if (LOCAL_PATH_PATTERN.test(text)) return false;
  return true;
}

export function normalizeTopic(topic: string): string {
  return stripControlChars(topic, false)
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "");
}

export function charLength(s: string): number {
  return Array.from(s).length;
}

export function truncateChars(s: string, max: number): string {
  const arr = Array.from(s);
  return arr.length <= max ? s : arr.slice(0, max).join("");
}

export function parseObservationResponse(raw: string): { ok: true; data: ParsedObservation } | { ok: false; reason: string } {
  const trimmed = raw.trim();
  const fenceMatch = trimmed.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i);
  const candidate = fenceMatch ? (fenceMatch[1] ?? "").trim() : trimmed;

  let parsed: any;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return { ok: false, reason: "返回内容不是合法 JSON" };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "返回 JSON 根结构不是对象" };
  }
  if (typeof parsed.show !== "boolean") {
    return { ok: false, reason: "缺少布尔字段 show" };
  }

  let reminder: ParsedObservation["reminder"] = null;
  let reminderSkipReason: string | null = null;

  if (parsed.show === true) {
    const tag = parsed.tag;
    const topic = typeof parsed.topic === "string" ? stripControlChars(parsed.topic, false) : "";
    const title = typeof parsed.title === "string" ? stripControlChars(parsed.title, false) : "";
    const body = typeof parsed.body === "string" ? stripControlChars(parsed.body, true) : "";
    const detail = typeof parsed.detail === "string" ? stripControlChars(parsed.detail, true) : "";
    const rawScope = parsed.scope;
    const scope: TopicScope = rawScope === "global" ? "global" : "project";

    if (tag !== "alert" && tag !== "knowledge") {
      reminderSkipReason = "提醒 tag 非法";
    } else if (!topic || !title || !body || !detail) {
      reminderSkipReason = "提醒缺少必填字段（topic/title/body/detail）";
    } else if (
      charLength(topic) > 120 ||
      charLength(title) > 120 ||
      charLength(body) > 400 ||
      charLength(detail) > 2000
    ) {
      reminderSkipReason = "提醒字段超长";
    } else if (
      containsSensitiveContent(topic) ||
      containsSensitiveContent(title) ||
      containsSensitiveContent(body) ||
      containsSensitiveContent(detail)
    ) {
      reminderSkipReason = "提醒包含敏感内容已丢弃";
    } else {
      const effectiveScope: TopicScope =
        scope === "global" && isSafeForGlobal(topic) ? "global" : "project";
      reminder = { tag, topic, scope: effectiveScope, title, body, detail };
    }
  }

  let memory: ParsedObservation["memory"] = null;
  let memorySkipReason: string | null = null;

  if (parsed.memory !== undefined && parsed.memory !== null) {
    if (typeof parsed.memory !== "object" || Array.isArray(parsed.memory)) {
      memorySkipReason = "memory 字段格式无效";
    } else {
      const text = typeof parsed.memory.text === "string" ? stripControlChars(parsed.memory.text, false) : "";
      const replaceRaw = parsed.memory.replace;
      const hasReplace = replaceRaw !== undefined && replaceRaw !== null;
      const replaceValid =
        !hasReplace || (typeof replaceRaw === "number" && Number.isInteger(replaceRaw) && replaceRaw >= 1);

      if (!text) {
        memorySkipReason = "便签内容为空";
      } else if (charLength(text) > MAX_MEMORY_CHARS) {
        memorySkipReason = "便签超过 100 字符上限";
      } else if (!replaceValid) {
        memorySkipReason = "便签 replace 编号非法";
      } else if (containsSensitiveContent(text)) {
        memorySkipReason = "便签包含敏感内容已丢弃";
      } else {
        memory = hasReplace ? { text, replace: replaceRaw as number } : { text };
      }
    }
  }

  return {
    ok: true,
    data: { reminder, reminderSkipReason, memory, memorySkipReason },
  };
}

// ---------- Fixed Shell Scripts for Safe Atomic Storage & Git ----------

const SH_GIT_PROJECT = `
set -eu
cwd="$1"
common=$(git -C "$cwd" rev-parse --path-format=absolute --git-common-dir 2>/dev/null || git -C "$cwd" rev-parse --git-common-dir 2>/dev/null) || exit 2
case "$common" in
  /*) abs="$common" ;;
  *) abs="$cwd/$common" ;;
esac
phys=$(cd "$abs" && pwd -P) || exit 2
base=$(basename "$phys")
if [ "$base" = ".git" ]; then
  name=$(basename "$(dirname "$phys")")
else
  name="$base"
fi
printf '%s\\n%s\\n' "$phys" "$name"
`;

const SH_SAFE_READ = `
set -eu
root="$1"
target="$2"
uid=$(id -u)
if [ -L "$root" ]; then
  printf 'ERR:SYMLINK_ROOT\\n' >&2
  exit 3
fi
if [ -e "$root" ]; then
  owner=$(stat -f '%u' "$root" 2>/dev/null || stat -c '%u' "$root")
  [ "$owner" = "$uid" ] || { printf 'ERR:BAD_OWNER\\n' >&2; exit 3; }
fi
dir=$(dirname "$target")
if [ -L "$dir" ] || [ -L "$target" ]; then
  printf 'ERR:SYMLINK_TARGET\\n' >&2
  exit 3
fi
if [ ! -e "$target" ]; then
  exit 4
fi
owner=$(stat -f '%u' "$target" 2>/dev/null || stat -c '%u' "$target")
[ "$owner" = "$uid" ] || { printf 'ERR:BAD_OWNER\\n' >&2; exit 3; }
cat "$target"
`;

const SH_LOCK_ACQUIRE = `
set -eu
root="$1"
lockdir="$root/.lock"
uid=$(id -u)
umask 077
if [ -L "$root" ]; then
  printf 'ERR:SYMLINK_ROOT\\n' >&2
  exit 3
fi
mkdir -p "$root" "$root/projects"
chmod 700 "$root" "$root/projects"
owner=$(stat -f '%u' "$root" 2>/dev/null || stat -c '%u' "$root")
[ "$owner" = "$uid" ] || { printf 'ERR:BAD_OWNER\\n' >&2; exit 3; }

i=0
while [ "$i" -lt 80 ]; do
  if mkdir "$lockdir" 2>/dev/null; then
    now=$(date +%s)
    printf 'pid=%s ts=%s client=claude\\n' "$$" "$now" > "$lockdir/owner"
    chmod 600 "$lockdir/owner" 2>/dev/null || true
    exit 0
  fi
  if [ -f "$lockdir/owner" ]; then
    now=$(date +%s)
    old_ts=$(sed -n 's/.*ts=\\([0-9]*\\).*/\\1/p' "$lockdir/owner" 2>/dev/null || printf '0')
    old_pid=$(sed -n 's/.*pid=\\([0-9]*\\).*/\\1/p' "$lockdir/owner" 2>/dev/null || printf '0')
    age=$((now - \${old_ts:-0}))
    if [ "$age" -gt 15 ]; then
      if [ -z "$old_pid" ] || ! kill -0 "$old_pid" 2>/dev/null; then
        rm -rf "$lockdir" 2>/dev/null || true
        continue
      fi
    fi
  fi
  sleep 0.05
  i=$((i + 1))
done
printf 'ERR:LOCK_TIMEOUT\\n' >&2
exit 5
`;

const SH_LOCK_RELEASE = `
set -eu
rm -rf "$1/.lock" 2>/dev/null || true
`;

const SH_SAFE_ATOMIC_WRITE = `
set -eu
root="$1"
target="$2"
content="$3"
uid=$(id -u)
umask 077
if [ -L "$root" ]; then
  printf 'ERR:SYMLINK_ROOT\\n' >&2
  exit 3
fi
dir=$(dirname "$target")
if [ -L "$dir" ] || [ -L "$target" ]; then
  printf 'ERR:SYMLINK_TARGET\\n' >&2
  exit 3
fi
mkdir -p "$dir"
chmod 700 "$root" "$dir"
if [ -e "$target" ]; then
  owner=$(stat -f '%u' "$target" 2>/dev/null || stat -c '%u' "$target")
  [ "$owner" = "$uid" ] || { printf 'ERR:BAD_OWNER\\n' >&2; exit 3; }
fi
tmp="$dir/.tmp.$(basename "$target").$$.$(date +%s)"
if [ -L "$tmp" ]; then
  printf 'ERR:SYMLINK_TMP\\n' >&2
  exit 3
fi
printf '%s\\n' "$content" > "$tmp"
chmod 600 "$tmp"
mv -f "$tmp" "$target"
`;

// ---------- Top-Level Helpers Using $ (Mods Compiler Rule) ----------

async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function getDataRoot($: any): Promise<string> {
  const override = await $.env.get("YSK_DATA_DIR");
  if (typeof override === "string" && override.trim()) {
    return override.trim().replace(/\/+$/, "");
  }
  const home = await $.env.get("HOME");
  const base = typeof home === "string" && home.trim() ? home.trim().replace(/\/+$/, "") : "/tmp";
  return `${base}/.local/share/you-should-know`;
}

async function getNowIso($: any): Promise<string> {
  const ms = await $.clock.now();
  return new Date(ms).toISOString();
}

async function getNowMs($: any): Promise<number> {
  return await $.clock.now();
}

async function resolveProject($: any, cwd: string): Promise<ProjectContext | null> {
  if (!cwd) return null;
  try {
    const res = await $.process.run(["/bin/sh", "-c", SH_GIT_PROJECT, "--", cwd]);
    if (res.exitCode !== 0) return null;
    const lines = String(res.stdout ?? "").trim().split("\n");
    const commonDir = lines[0]?.trim() ?? "";
    const projectName = lines[1]?.trim() || "repository";
    if (!commonDir) return null;
    const projectId = await sha256Hex(commonDir);
    return { projectId, projectName, commonDir };
  } catch {
    return null;
  }
}

function defaultGlobalStore(): GlobalStore {
  return { version: 1, known: [], interests: [] };
}

function defaultProjectStore(projectName = ""): ProjectStore {
  return {
    version: 1,
    projectName,
    enabled: { claude: false, codex: false },
    toggleEpoch: { claude: 0, codex: 0 },
    known: [],
    seen: [],
    memories: [],
  };
}

function normalizeGlobalStore(raw: any): GlobalStore | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (raw.version !== undefined && raw.version !== 1) return null;
  return {
    version: 1,
    known: Array.isArray(raw.known) ? raw.known.filter((x: any) => typeof x === "string") : [],
    interests: Array.isArray(raw.interests) ? raw.interests.filter((x: any) => typeof x === "string") : [],
  };
}

function normalizeProjectStore(raw: any, projectName = ""): ProjectStore | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (raw.version !== undefined && raw.version !== 1) return null;
  const enabledObj = raw.enabled && typeof raw.enabled === "object" ? raw.enabled : {};
  const epochObj = raw.toggleEpoch && typeof raw.toggleEpoch === "object" ? raw.toggleEpoch : {};
  const seenArr: SeenEntry[] = Array.isArray(raw.seen)
    ? raw.seen
        .filter((x: any) => x && typeof x.topic === "string" && typeof x.at === "string")
        .map((x: any) => ({ topic: x.topic, at: x.at }))
    : [];
  return {
    version: 1,
    projectName: typeof raw.projectName === "string" && raw.projectName ? raw.projectName : projectName,
    enabled: {
      claude: Boolean(enabledObj.claude),
      codex: Boolean(enabledObj.codex),
    },
    toggleEpoch: {
      claude: typeof epochObj.claude === "number" ? epochObj.claude : 0,
      codex: typeof epochObj.codex === "number" ? epochObj.codex : 0,
    },
    known: Array.isArray(raw.known) ? raw.known.filter((x: any) => typeof x === "string") : [],
    seen: seenArr,
    memories: Array.isArray(raw.memories) ? raw.memories.filter((x: any) => typeof x === "string") : [],
  };
}

function pruneSeen(seen: SeenEntry[], nowMs: number): SeenEntry[] {
  return seen.filter((entry) => {
    const t = Date.parse(entry.at);
    return Number.isFinite(t) && nowMs - t <= SEEN_TTL_MS;
  });
}

async function readJsonSafe(
  $: any,
  root: string,
  target: string
): Promise<{ status: "ok"; data: any } | { status: "missing" } | { status: "error"; reason: string }> {
  try {
    const res = await $.process.run(["/bin/sh", "-c", SH_SAFE_READ, "--", root, target]);
    if (res.exitCode === 4) return { status: "missing" };
    if (res.exitCode !== 0) {
      return { status: "error", reason: String(res.stderr ?? "").trim() || "文件读取受阻" };
    }
    try {
      return { status: "ok", data: JSON.parse(String(res.stdout ?? "")) };
    } catch {
      return { status: "error", reason: "JSON 文件已损坏（已保留原文件未覆盖）" };
    }
  } catch (err: any) {
    return { status: "error", reason: String(err?.message ?? err) };
  }
}

async function withWriteLock<T>(
  $: any,
  root: string,
  fn: () => Promise<T>
): Promise<{ ok: true; value: T } | { ok: false; reason: string }> {
  try {
    const acq = await $.process.run(["/bin/sh", "-c", SH_LOCK_ACQUIRE, "--", root]);
    if (acq.exitCode !== 0) {
      return { ok: false, reason: String(acq.stderr ?? "").trim() || "获取写锁失败" };
    }
  } catch (err: any) {
    return { ok: false, reason: String(err?.message ?? err) };
  }
  try {
    const value = await fn();
    return { ok: true, value };
  } finally {
    try {
      await $.process.run(["/bin/sh", "-c", SH_LOCK_RELEASE, "--", root]);
    } catch {}
  }
}

async function atomicWriteJson(
  $: any,
  root: string,
  target: string,
  obj: unknown
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const serialized = JSON.stringify(obj, null, 2);
  try {
    const res = await $.process.run(["/bin/sh", "-c", SH_SAFE_ATOMIC_WRITE, "--", root, target, serialized]);
    if (res.exitCode !== 0) {
      return { ok: false, reason: String(res.stderr ?? "").trim() || "原子写入失败" };
    }
    return { ok: true };
  } catch (err: any) {
    return { ok: false, reason: String(err?.message ?? err) };
  }
}

async function readGlobalStore($: any, root: string): Promise<{ ok: true; data: GlobalStore } | { ok: false; reason: string }> {
  const r = await readJsonSafe($, root, `${root}/global.json`);
  if (r.status === "missing") return { ok: true, data: defaultGlobalStore() };
  if (r.status === "error") return { ok: false, reason: r.reason };
  const norm = normalizeGlobalStore(r.data);
  if (!norm) return { ok: false, reason: "global.json 格式或版本不受支持（已保留原文件）" };
  return { ok: true, data: norm };
}

async function readProjectStore(
  $: any,
  root: string,
  proj: ProjectContext
): Promise<{ ok: true; data: ProjectStore } | { ok: false; reason: string }> {
  const r = await readJsonSafe($, root, `${root}/projects/${proj.projectId}.json`);
  if (r.status === "missing") return { ok: true, data: defaultProjectStore(proj.projectName) };
  if (r.status === "error") return { ok: false, reason: r.reason };
  const norm = normalizeProjectStore(r.data, proj.projectName);
  if (!norm) return { ok: false, reason: "项目记忆文件格式或版本不受支持（已保留原文件）" };
  return { ok: true, data: norm };
}

async function updateGlobalLocked(
  $: any,
  root: string,
  mutator: (g: GlobalStore) => { changed: boolean; message?: string; error?: string }
): Promise<{ ok: true; message?: string } | { ok: false; reason: string }> {
  const lockRes = await withWriteLock($, root, async () => {
    const cur = await readGlobalStore($, root);
    if (!cur.ok) return { ok: false as const, reason: cur.reason };
    const m = mutator(cur.data);
    if (m.error) return { ok: false as const, reason: m.error };
    if (!m.changed) return { ok: true as const, message: m.message };
    const w = await atomicWriteJson($, root, `${root}/global.json`, cur.data);
    if (!w.ok) return { ok: false as const, reason: w.reason };
    return { ok: true as const, message: m.message };
  });
  if (!lockRes.ok) return lockRes;
  return lockRes.value;
}

async function updateProjectLocked(
  $: any,
  root: string,
  proj: ProjectContext,
  mutator: (p: ProjectStore) => { changed: boolean; message?: string; error?: string }
): Promise<{ ok: true; data?: ProjectStore; message?: string } | { ok: false; reason: string }> {
  const lockRes = await withWriteLock($, root, async () => {
    const cur = await readProjectStore($, root, proj);
    if (!cur.ok) return { ok: false as const, reason: cur.reason };
    cur.data.projectName = proj.projectName;
    const m = mutator(cur.data);
    if (m.error) return { ok: false as const, reason: m.error };
    if (!m.changed) return { ok: true as const, data: cur.data, message: m.message };
    const w = await atomicWriteJson($, root, `${root}/projects/${proj.projectId}.json`, cur.data);
    if (!w.ok) return { ok: false as const, reason: w.reason };
    return { ok: true as const, data: cur.data, message: m.message };
  });
  if (!lockRes.ok) return lockRes;
  return lockRes.value;
}

async function syncSessionIdentity($: any, cwdHint?: string): Promise<void> {
  let sid = session.sessionId;
  try {
    const idVal = await $.session.id();
    if (typeof idVal === "string" && idVal) sid = idVal;
  } catch {}
  if (sid && session.sessionId && sid !== session.sessionId) {
    session = createEmptySession(sid, cwdHint || session.cwd);
    $.ui.invalidate("ui.render");
  } else if (sid && !session.sessionId) {
    session.sessionId = sid;
  }
  if (cwdHint) session.cwd = cwdHint;
}

// ---------- Core Observation Flow (Single Fork) ----------

async function runObservation(
  $: any,
  proj: ProjectContext,
  coveredTurns: number,
  isManual: boolean,
  startToggleEpoch: number
): Promise<void> {
  const root = await getDataRoot($);
  const runId = ++session.runId;
  const startedAt = await getNowMs($);
  const baseTotalAnswers = session.totalAnswers;
  const originSessionId = session.sessionId;

  session.running = true;
  session.runStartedAt = startedAt;

  try {
    const gRes = await readGlobalStore($, root);
    const pRes = await readProjectStore($, root, proj);
    if (!gRes.ok || !pRes.ok) {
      session.lastStatus = {
        kind: "error",
        reason: !gRes.ok ? gRes.reason : (pRes as { ok: false; reason: string }).reason,
        at: await getNowIso($),
      };
      return;
    }

    const nowMs = await getNowMs($);
    const activeSeen = pruneSeen(pRes.data.seen, nowMs);
    const snapshotMemories = [...pRes.data.memories];
    const knownTopics = Array.from(new Set([...gRes.data.known, ...pRes.data.known]));

    const prompt = buildObservationPrompt({
      coveredTurns,
      isManual,
      knownTopics,
      interests: gRes.data.interests.slice(-20),
      seenTopics: activeSeen.map((s) => s.topic),
      memories: snapshotMemories,
    });

    const forkRes = await $.model.fork({ prompt });
    const usage: UsageInfo | undefined = forkRes?.usage
      ? {
          inputTokens: forkRes.usage.input_tokens,
          outputTokens: forkRes.usage.output_tokens,
          cacheReadTokens: forkRes.usage.cache_read_input_tokens,
          cacheCreationTokens: forkRes.usage.cache_creation_input_tokens,
        }
      : undefined;

    // Verify task is still current & session did not switch
    if (session.runId !== runId || session.sessionId !== originSessionId) {
      return;
    }

    if (!forkRes || !forkRes.isAnswered || typeof forkRes.text !== "string") {
      session.lastStatus = {
        kind: "error",
        reason: `分叉未返回回答（${forkRes?.reason ?? "unknown"}）`,
        at: await getNowIso($),
        usage,
      };
      return;
    }

    // Re-read project toggle & toggleEpoch before any write or display
    const latestProj = await readProjectStore($, root, proj);
    if (!latestProj.ok) {
      session.lastStatus = { kind: "error", reason: latestProj.reason, at: await getNowIso($), usage };
      return;
    }
    if (
      !latestProj.data.enabled[CLIENT_KEY] ||
      latestProj.data.toggleEpoch[CLIENT_KEY] !== startToggleEpoch
    ) {
      session.lastStatus = {
        kind: "stale",
        reason: "项目在检查期间已关闭或重新开启，已丢弃旧结果",
        at: await getNowIso($),
        usage,
      };
      return;
    }

    const parsed = parseObservationResponse(forkRes.text);
    if (!parsed.ok) {
      session.lastStatus = { kind: "error", reason: parsed.reason, at: await getNowIso($), usage };
      return;
    }

    const { reminder, reminderSkipReason, memory } = parsed.data;

    // 1. Apply valid project memory note (independent of reminder validity)
    if (memory) {
      await updateProjectLocked($, root, proj, (p) => {
        if (!p.enabled[CLIENT_KEY] || p.toggleEpoch[CLIENT_KEY] !== startToggleEpoch) {
          return { changed: false };
        }
        if (memory.replace !== undefined) {
          const idx = memory.replace - 1;
          if (idx < 0 || idx >= snapshotMemories.length || idx >= p.memories.length) {
            return { changed: false };
          }
          // Only replace if original text matches what was passed into the fork
          if (p.memories[idx] !== snapshotMemories[idx]) {
            return { changed: false };
          }
          if (p.memories[idx] === memory.text) return { changed: false };
          p.memories[idx] = memory.text;
          return { changed: true };
        }
        const normNew = normalizeTopic(memory.text);
        if (p.memories.some((m) => normalizeTopic(m) === normNew)) {
          return { changed: false };
        }
        p.memories.push(memory.text);
        while (p.memories.length > MAX_MEMORIES) {
          p.memories.shift();
        }
        return { changed: true };
      });
    }

    // 2. Validate freshness and dedup before displaying reminder
    if (!reminder) {
      session.lastStatus = {
        kind: reminderSkipReason ? "skipped" : "silent",
        reason: reminderSkipReason ?? (memory ? "本次无提醒，已记录一条项目便签" : "本次无需提醒"),
        at: await getNowIso($),
        usage,
      };
      return;
    }

    // Discard unshown reminder if a new assistant answer already completed during fork
    if (session.totalAnswers > baseTotalAnswers) {
      session.lastStatus = {
        kind: "stale",
        reason: "等待分叉期间主代理已完成新回答，旧提醒已丢弃",
        at: await getNowIso($),
        usage,
      };
      return;
    }

    // Dedup check against 30-day seen topics inside lock & record seen only on display
    const normTopic = normalizeTopic(reminder.topic);
    const nowIso = await getNowIso($);
    const nowMs2 = await getNowMs($);
    let duplicateFound = false;

    const seenWrite = await updateProjectLocked($, root, proj, (p) => {
      if (!p.enabled[CLIENT_KEY] || p.toggleEpoch[CLIENT_KEY] !== startToggleEpoch) {
        return { changed: false, error: "STALE_EPOCH" };
      }
      p.seen = pruneSeen(p.seen, nowMs2);
      if (p.seen.some((s) => normalizeTopic(s.topic) === normTopic)) {
        duplicateFound = true;
        return { changed: false };
      }
      // If active reminder is currently expanded, don't clobber it; queue as pending and record seen on actual display
      if (session.activeReminder && !session.activeReminder.closed && session.activeReminder.expanded) {
        return { changed: false };
      }
      p.seen.push({ topic: reminder.topic, at: nowIso });
      return { changed: true };
    });

    if (!seenWrite.ok) {
      session.lastStatus = {
        kind: seenWrite.reason === "STALE_EPOCH" ? "stale" : "error",
        reason: seenWrite.reason === "STALE_EPOCH" ? "项目开关已变化，旧提醒已丢弃" : seenWrite.reason,
        at: nowIso,
        usage,
      };
      return;
    }

    if (duplicateFound) {
      session.lastStatus = {
        kind: "skipped",
        reason: `30 天内已展示过相同主题（${reminder.topic}）`,
        at: nowIso,
        usage,
      };
      return;
    }

    const item: ReminderItem = {
      id: session.nextReminderId++,
      tag: reminder.tag,
      topic: reminder.topic,
      scope: reminder.scope,
      title: reminder.title,
      body: reminder.body,
      detail: reminder.detail,
      createdAt: nowIso,
      expanded: false,
      closed: false,
      feedback: null,
    };

    if (session.activeReminder && !session.activeReminder.closed && session.activeReminder.expanded) {
      session.pendingReminder = item;
      session.lastStatus = {
        kind: "shown",
        reason: `新提醒已就绪（当前卡片正在展开，关闭后展示）：${item.title}`,
        at: nowIso,
        usage,
      };
    } else {
      session.activeReminder = item;
      session.history.push(item);
      if (session.history.length > MAX_HISTORY) {
        session.history.splice(0, session.history.length - MAX_HISTORY);
      }
      session.lastStatus = {
        kind: "shown",
        reason: `已展示：${item.title}`,
        at: nowIso,
        usage,
      };
      $.ui.invalidate("ui.render");
    }
  } catch (err: any) {
    if (session.runId === runId) {
      session.lastStatus = {
        kind: "error",
        reason: `分叉执行异常：${String(err?.message ?? err)}`,
        at: await getNowIso($),
      };
    }
  } finally {
    if (session.runId === runId) {
      session.running = false;
    }
  }
}

// ---------- Reminder Actions (0-6) ----------

async function promotePendingIfAny($: any, proj: ProjectContext | null): Promise<void> {
  if (!session.pendingReminder || !proj) return;
  const nextItem = session.pendingReminder;
  session.pendingReminder = null;
  const root = await getDataRoot($);
  const nowIso = await getNowIso($);
  const nowMs = await getNowMs($);
  const normTopic = normalizeTopic(nextItem.topic);
  let dup = false;
  const res = await updateProjectLocked($, root, proj, (p) => {
    if (!p.enabled[CLIENT_KEY]) return { changed: false, error: "DISABLED" };
    p.seen = pruneSeen(p.seen, nowMs);
    if (p.seen.some((s) => normalizeTopic(s.topic) === normTopic)) {
      dup = true;
      return { changed: false };
    }
    p.seen.push({ topic: nextItem.topic, at: nowIso });
    return { changed: true };
  });
  if (!res.ok || dup) return;
  session.activeReminder = nextItem;
  session.history.push(nextItem);
  if (session.history.length > MAX_HISTORY) {
    session.history.splice(0, session.history.length - MAX_HISTORY);
  }
}

function buildDiscussionQuote(item: ReminderItem, followUp: string): string {
  const icon = item.tag === "alert" ? "⚑ 注意" : "💡 你应该知道";
  const lines = [
    "[以下内容来自观察者插件（You Should Know），仅供核对，不代表已同意结论或授权修改项目]",
    `${icon} · ${stripControlChars(item.title, false)}`,
    stripControlChars(item.body, true),
    `依据与详情：${stripControlChars(item.detail, true)}`,
  ];
  if (followUp.trim()) {
    lines.push("", `追问：${stripControlChars(followUp, true)}`);
  }
  return lines.join("\n");
}

async function handleReminderAction(
  $: any,
  action: "0" | "1" | "2" | "3" | "4" | "5" | "6",
  extraText: string,
  targetId?: number
): Promise<string> {
  const target = session.activeReminder;
  if (!target || target.closed) {
    return "当前没有可操作的提醒，可输入 /ysk 查看本会话历史记录。";
  }
  if (targetId !== undefined && target.id !== targetId) {
    return "该提醒已过期或已切换，请重新查看当前卡片。";
  }

  const proj = await resolveProject($, session.cwd);
  const root = await getDataRoot($);

  if (action === "1") {
    target.expanded = !target.expanded;
    $.ui.invalidate("ui.render");
    return target.expanded
      ? `${target.tag === "alert" ? "⚑ 注意" : "💡 你应该知道"} · ${target.title}\n\n${target.detail}\n\n1 收起  2 已知  3 讨论  4 有帮助  5 没帮助  6 判断错误  0 关闭`
      : `已收起提醒：${target.title}`;
  }

  if (action === "0") {
    target.closed = true;
    session.activeReminder = null;
    await promotePendingIfAny($, proj);
    $.ui.invalidate("ui.render");
    return `已关闭提醒：${target.title}`;
  }

  if (action === "3") {
    const quote = buildDiscussionQuote(target, extraText);
    let existing = "";
    try {
      const cur = await $.prompt.read();
      if (cur && typeof cur.text === "string") existing = cur.text;
    } catch {}
    const combined = existing.trim() ? `${existing}\n\n${quote}` : quote;
    try {
      const filled = await $.prompt.fill({ text: combined });
      if (filled && filled.isFilled) {
        return "已将选中的提醒引用填入输入框并保留原有草稿，请确认后发送。";
      }
    } catch {}
    try {
      await $.ui.copy(quote);
      return `无法直接填入输入框，已复制到剪贴板，可手动粘贴：\n\n${quote}`;
    } catch {
      return `无法直接填入输入框，可手动复制以下引用：\n\n${quote}`;
    }
  }

  if (action === "2") {
    const topic = stripControlChars(target.topic, false);
    const useGlobal = target.scope === "global" && isSafeForGlobal(topic);
    let saveRes: { ok: true; message?: string } | { ok: false; reason: string };
    if (useGlobal) {
      saveRes = await updateGlobalLocked($, root, (g) => {
        const norm = normalizeTopic(topic);
        if (g.known.some((k) => normalizeTopic(k) === norm)) return { changed: false };
        g.known.push(topic);
        return { changed: true };
      });
    } else if (proj) {
      saveRes = await updateProjectLocked($, root, proj, (p) => {
        const norm = normalizeTopic(topic);
        if (p.known.some((k) => normalizeTopic(k) === norm)) return { changed: false };
        p.known.push(topic);
        return { changed: true };
      });
    } else {
      return "保存失败：无法识别当前 Git 项目，无法写入项目已知主题。";
    }
    if (!saveRes.ok) return `反馈保存失败：${saveRes.reason}`;
    target.feedback = "已知";
    target.closed = true;
    session.activeReminder = null;
    await promotePendingIfAny($, proj);
    $.ui.invalidate("ui.render");
    return `已标记为已知（${useGlobal ? "全局" : "当前项目"}）：${topic}`;
  }

  // Actions 4, 5, 6 require expanded state (per design §5)
  if (!target.expanded) {
    return "请先按 1 展开查看详情，再选择 4（有帮助）、5（没帮助）或 6（判断错误）。";
  }

  if (action === "4" || action === "5") {
    const helpful = action === "4";
    const topic = stripControlChars(target.topic, false);
    const sentence = truncateChars(
      helpful ? `用户认为「${topic}」的提醒有帮助` : `用户认为「${topic}」的提醒没帮助`,
      MAX_MEMORY_CHARS
    );
    const useGlobal = target.scope === "global" && isSafeForGlobal(sentence);
    let saveRes: { ok: true; message?: string } | { ok: false; reason: string };
    if (useGlobal) {
      saveRes = await updateGlobalLocked($, root, (g) => {
        const norm = normalizeTopic(sentence);
        if (g.interests.some((i) => normalizeTopic(i) === norm)) return { changed: false };
        g.interests.push(sentence);
        while (g.interests.length > MAX_INTERESTS) g.interests.shift();
        return { changed: true };
      });
    } else if (proj) {
      saveRes = await updateProjectLocked($, root, proj, (p) => {
        const norm = normalizeTopic(sentence);
        if (p.memories.some((m) => normalizeTopic(m) === norm)) return { changed: false };
        p.memories.push(sentence);
        while (p.memories.length > MAX_MEMORIES) p.memories.shift();
        return { changed: true };
      });
    } else {
      return "反馈保存失败：无法识别当前 Git 项目。";
    }
    if (!saveRes.ok) return `反馈保存失败：${saveRes.reason}`;
    target.feedback = helpful ? "有帮助" : "没帮助";
    $.ui.invalidate("ui.render");
    return `已记录反馈「${target.feedback}」（${useGlobal ? "全局兴趣" : "当前项目"}）：${topic}`;
  }

  // Action 6: 判断错误
  const correction = stripControlChars(extraText, false);
  if (correction) {
    if (containsSensitiveContent(correction)) {
      return "纠正内容包含疑似密钥或凭据，已拒绝写入项目便签。";
    }
    if (charLength(correction) > MAX_MEMORY_CHARS) {
      return `纠正内容超过 ${MAX_MEMORY_CHARS} 个字符上限，请精简后重试。`;
    }
    if (!proj) {
      return "反馈保存失败：无法识别当前 Git 项目，无法写入纠正便签。";
    }
    const saveRes = await updateProjectLocked($, root, proj, (p) => {
      const norm = normalizeTopic(correction);
      if (p.memories.some((m) => normalizeTopic(m) === norm)) return { changed: false };
      p.memories.push(correction);
      while (p.memories.length > MAX_MEMORIES) p.memories.shift();
      return { changed: true };
    });
    if (!saveRes.ok) return `纠正保存失败：${saveRes.reason}`;
  }
  target.feedback = correction ? "判断错误（已记录纠正）" : "判断错误";
  target.closed = true;
  session.activeReminder = null;
  await promotePendingIfAny($, proj);
  $.ui.invalidate("ui.render");
  return correction
    ? `已标记判断错误并记入当前项目便签：${correction}`
    : "已标记判断错误并关闭提醒（兴趣偏好未改变；如需补充项目便签，可使用 /ysk 6 纠正内容）。";
}

// ---------- Memory Management Commands ----------

async function handleMemoryList($: any, proj: ProjectContext | null): Promise<string> {
  const root = await getDataRoot($);
  const gRes = await readGlobalStore($, root);
  if (!gRes.ok) return `读取全局记忆失败：${gRes.reason}`;

  let pData: ProjectStore | null = null;
  if (proj) {
    const pRes = await readProjectStore($, root, proj);
    if (!pRes.ok) return `读取项目记忆失败：${pRes.reason}`;
    pData = pRes.data;
  }

  const list: MemoryListEntry[] = [];
  let num = 1;
  const lines: string[] = [];

  lines.push("【全局 · 已知主题】");
  if (gRes.data.known.length === 0) lines.push("  （无）");
  for (const text of gRes.data.known) {
    list.push({ num, bucket: "global_known", text });
    lines.push(`  ${num}. ${text}`);
    num++;
  }

  lines.push("【全局 · 近期兴趣】");
  if (gRes.data.interests.length === 0) lines.push("  （无）");
  for (const text of gRes.data.interests) {
    list.push({ num, bucket: "global_interests", text });
    lines.push(`  ${num}. ${text}`);
    num++;
  }

  if (proj && pData) {
    lines.push(`【当前项目（${proj.projectName}）· 已知主题】`);
    if (pData.known.length === 0) lines.push("  （无）");
    for (const text of pData.known) {
      list.push({ num, bucket: "project_known", text });
      lines.push(`  ${num}. ${text}`);
      num++;
    }

    lines.push(`【当前项目（${proj.projectName}）· 项目便签】`);
    if (pData.memories.length === 0) lines.push("  （无）");
    for (const text of pData.memories) {
      list.push({ num, bucket: "project_memories", text });
      lines.push(`  ${num}. ${text}`);
      num++;
    }
  } else {
    lines.push("【当前项目】（未在 Git 仓库内，仅显示全局记忆）");
  }

  session.lastMemoryList = list;
  session.lastMemoryProjectId = proj ? proj.projectId : null;
  session.pendingForget = null;

  lines.push("", "编辑：/ysk memory edit <编号> <新内容>　删除：/ysk forget <编号>");
  return lines.join("\n");
}

async function handleMemoryEdit($: any, proj: ProjectContext | null, numStr: string, newTextRaw: string): Promise<string> {
  const num = Number(numStr);
  if (!Number.isInteger(num) || num < 1) return "请提供有效的条目编号，先运行 /ysk memory 查看。";
  const newText = stripControlChars(newTextRaw, false);
  if (!newText) return "新内容不能为空。";
  if (containsSensitiveContent(newText)) return "新内容包含疑似敏感凭据，已拒绝保存。";

  const entry = session.lastMemoryList.find((e) => e.num === num);
  if (!entry) return `编号 ${num} 已失效或不存在，请先重新运行 /ysk memory。`;
  if ((entry.bucket === "project_known" || entry.bucket === "project_memories") && (!proj || proj.projectId !== session.lastMemoryProjectId)) {
    return "当前项目已变化，请重新运行 /ysk memory 后再编辑。";
  }
  if (entry.bucket === "project_memories" && charLength(newText) > MAX_MEMORY_CHARS) {
    return `项目便签不能超过 ${MAX_MEMORY_CHARS} 个字符。`;
  }
  if ((entry.bucket === "global_known" || entry.bucket === "global_interests") && !isSafeForGlobal(newText)) {
    return "全局记忆不能包含本地路径或敏感内容。";
  }

  const root = await getDataRoot($);
  let res: { ok: true; message?: string } | { ok: false; reason: string };

  if (entry.bucket === "global_known" || entry.bucket === "global_interests") {
    res = await updateGlobalLocked($, root, (g) => {
      const arr = entry.bucket === "global_known" ? g.known : g.interests;
      const idx = arr.indexOf(entry.text);
      if (idx === -1) return { changed: false, error: "原条目已被其他操作修改或删除，请重新运行 /ysk memory。" };
      arr[idx] = newText;
      return { changed: true };
    });
  } else {
    res = await updateProjectLocked($, root, proj!, (p) => {
      const arr = entry.bucket === "project_known" ? p.known : p.memories;
      const idx = arr.indexOf(entry.text);
      if (idx === -1) return { changed: false, error: "原条目已被其他操作修改或删除，请重新运行 /ysk memory。" };
      arr[idx] = newText;
      return { changed: true };
    });
  }

  if (!res.ok) return `编辑失败：${res.reason}`;
  entry.text = newText;
  return `已更新第 ${num} 条记录：${newText}`;
}

function bucketLabel(bucket: MemoryListEntry["bucket"]): string {
  switch (bucket) {
    case "global_known":
      return "全局 · 已知主题";
    case "global_interests":
      return "全局 · 近期兴趣";
    case "project_known":
      return "当前项目 · 已知主题";
    case "project_memories":
      return "当前项目 · 项目便签";
  }
}

async function handleForget($: any, proj: ProjectContext | null, arg: string): Promise<string> {
  const root = await getDataRoot($);
  const nowMs = await getNowMs($);

  if (arg === "cancel") {
    if (!session.pendingForget) return "当前没有待确认的删除操作。";
    session.pendingForget = null;
    return "已取消删除操作。";
  }

  if (arg === "confirm") {
    const pf = session.pendingForget;
    if (!pf) return "当前没有待确认的删除操作，请先运行 /ysk forget <编号>。";
    session.pendingForget = null;
    if (nowMs > pf.expiresAt) return "删除确认已过期，请重新运行 /ysk memory 和 /ysk forget <编号>。";
    if (
      (pf.bucket === "project_known" || pf.bucket === "project_memories") &&
      (!proj || proj.projectId !== pf.projectId)
    ) {
      return "当前项目上下文已变化，已取消删除，请重新查看 /ysk memory。";
    }

    let res: { ok: true; message?: string } | { ok: false; reason: string };
    if (pf.bucket === "global_known" || pf.bucket === "global_interests") {
      res = await updateGlobalLocked($, root, (g) => {
        const arr = pf.bucket === "global_known" ? g.known : g.interests;
        const idx = arr.indexOf(pf.text);
        if (idx === -1) return { changed: false, error: "原条目已变化或已删除，请重新运行 /ysk memory。" };
        arr.splice(idx, 1);
        return { changed: true };
      });
    } else {
      res = await updateProjectLocked($, root, proj!, (p) => {
        const arr = pf.bucket === "project_known" ? p.known : p.memories;
        const idx = arr.indexOf(pf.text);
        if (idx === -1) return { changed: false, error: "原条目已变化或已删除，请重新运行 /ysk memory。" };
        arr.splice(idx, 1);
        return { changed: true };
      });
    }
    if (!res.ok) return `删除失败：${res.reason}`;
    session.lastMemoryList = session.lastMemoryList.filter((e) => !(e.bucket === pf.bucket && e.text === pf.text));
    return `已删除（${bucketLabel(pf.bucket)}）：${pf.text}`;
  }

  const num = Number(arg);
  if (!Number.isInteger(num) || num < 1) {
    return "用法：/ysk forget <编号>（先用 /ysk memory 查看编号），随后用 /ysk forget confirm 确认或 /ysk forget cancel 取消。";
  }
  const entry = session.lastMemoryList.find((e) => e.num === num);
  if (!entry) return `编号 ${num} 已失效或不存在，请先重新运行 /ysk memory。`;
  if (
    (entry.bucket === "project_known" || entry.bucket === "project_memories") &&
    (!proj || proj.projectId !== session.lastMemoryProjectId)
  ) {
    return "当前项目已变化，请重新运行 /ysk memory。";
  }

  session.pendingForget = {
    num: entry.num,
    bucket: entry.bucket,
    text: entry.text,
    projectId: proj ? proj.projectId : null,
    expiresAt: nowMs + FORGET_TTL_MS,
  };
  return [
    `即将删除以下记录：`,
    `- 范围：${bucketLabel(entry.bucket)}`,
    `- 内容：${entry.text}`,
    "",
    "确认删除请执行：/ysk forget confirm",
    "取消删除请执行：/ysk forget cancel",
  ].join("\n");
}

// ---------- /ysk Command Router ----------

async function handleYskCommand($: any, rawArgs: string): Promise<string> {
  const args = (rawArgs ?? "").trim();
  const proj = await resolveProject($, session.cwd);
  const root = await getDataRoot($);

  // Empty args: list recent 30 delivered reminders of current session
  if (!args) {
    if (session.history.length === 0) {
      return "当前会话暂无已展示的提醒。输入 /ysk status 查看状态，或 /ysk on 开启当前项目。";
    }
    const lines = ["当前会话最近已展示提醒（最多 30 条）："];
    for (const item of session.history) {
      const icon = item.tag === "alert" ? "⚑ 注意" : "💡 你应该知道";
      const state = item.closed ? (item.feedback ? `已关闭·${item.feedback}` : "已关闭") : "待处理";
      lines.push(`#${item.id} [${state}] ${icon} · ${item.title}`);
      lines.push(`   ${item.body}`);
    }
    return lines.join("\n");
  }

  if (args === "on") {
    if (!proj) {
      return "无法识别当前目录所属的 Git 仓库，保持关闭状态。请在 Git 项目目录中执行 /ysk on。";
    }
    let wasEnabled = false;
    const res = await updateProjectLocked($, root, proj, (p) => {
      wasEnabled = p.enabled[CLIENT_KEY];
      p.enabled[CLIENT_KEY] = true;
      p.toggleEpoch[CLIENT_KEY] = (p.toggleEpoch[CLIENT_KEY] || 0) + 1;
      return { changed: true };
    });
    if (!res.ok) return `开启失败：${res.reason}`;
    session.completedTurns = 0;
    if (wasEnabled) {
      return `Claude Code 对项目「${proj.projectName}」（${proj.projectId.slice(0, 12)}）已处于开启状态，覆盖全部子目录、分支与关联工作树。Codex 开关保持原状态。`;
    }
    return [
      `已为 Claude Code 开启项目提醒：`,
      `- 客户端：Claude Code（仅本端生效，Codex 保持原状态）`,
      `- 项目范围：${proj.projectName}（${proj.projectId.slice(0, 12)}，覆盖全部子目录、分支及已有和新建的关联工作树）`,
      `- 检查频率：每个会话主代理每完成 5 轮回答在后台只读分叉检查一次`,
      `- 额外用量：后台分叉继承当前会话模型与认证，会产生额外模型用量（缓存命中视宿主与服务商而定）`,
      `- 记忆共享：通用知识与兴趣跨项目共享、项目便签与去重仅在本项目内共享；检查所需的少量记忆会随分叉发给当前宿主模型服务商`,
      `- 关闭方式：在项目任意工作树执行 /ysk off（关闭会保留已有记忆，仍可通过 /ysk memory 和 /ysk forget 管理）`,
    ].join("\n");
  }

  if (args === "off") {
    if (!proj) {
      return "无法识别当前目录所属的 Git 仓库。";
    }
    const res = await updateProjectLocked($, root, proj, (p) => {
      p.enabled[CLIENT_KEY] = false;
      p.toggleEpoch[CLIENT_KEY] = (p.toggleEpoch[CLIENT_KEY] || 0) + 1;
      return { changed: true };
    });
    if (!res.ok) return `关闭失败：${res.reason}`;
    session.completedTurns = 0;
    session.activeReminder = null;
    session.pendingReminder = null;
    session.running = false;
    session.runId++;
    $.ui.invalidate("ui.render");
    return `已为 Claude Code 关闭项目「${proj.projectName}」（全部工作树）的提醒并作废待展示结果。已有记忆已保留，Codex 开关不受影响。`;
  }

  if (args === "status") {
    if (!proj) {
      return [
        "客户端：Claude Code",
        "当前项目：未识别（不在 Git 仓库中，保持关闭）",
        `最近状态：${session.lastStatus.kind}（${session.lastStatus.reason}）`,
      ].join("\n");
    }
    const pRes = await readProjectStore($, root, proj);
    if (!pRes.ok) {
      return `客户端：Claude Code\n当前项目：${proj.projectName}\n读取状态失败：${pRes.reason}`;
    }
    const enabled = pRes.data.enabled[CLIENT_KEY];
    const codexEnabled = pRes.data.enabled.codex;
    const nowMs = await getNowMs($);
    const stillRunning = session.running && nowMs - session.runStartedAt < RUN_TIMEOUT_MS;
    const lines = [
      "客户端：Claude Code",
      `项目：${proj.projectName}（${proj.projectId.slice(0, 12)}）`,
      `本端开关：${enabled ? "开启" : "关闭"}（Codex：${codexEnabled ? "开启" : "关闭"}）`,
      `本会话计数：${session.completedTurns} / 5（累计完整回答 ${session.totalAnswers} 轮）`,
      `正在检查：${stillRunning ? "是" : "否"}`,
      `最近结果：${session.lastStatus.kind} · ${session.lastStatus.reason}`,
    ];
    if (session.lastStatus.usage) {
      const u = session.lastStatus.usage;
      lines.push(
        `最近用量：输入 ${u.inputTokens ?? "未知"} / 输出 ${u.outputTokens ?? "未知"} / 缓存读取 ${u.cacheReadTokens ?? "未知"}`
      );
    }
    return lines.join("\n");
  }

  if (args === "check") {
    if (!proj) {
      return "无法识别当前 Git 项目，不能发起检查。";
    }
    const pRes = await readProjectStore($, root, proj);
    if (!pRes.ok) return `读取项目配置失败：${pRes.reason}`;
    if (!pRes.data.enabled[CLIENT_KEY]) {
      return `项目「${proj.projectName}」尚未开启 Claude Code 提醒，请先执行 /ysk on。`;
    }
    const nowMs = await getNowMs($);
    if (session.running && nowMs - session.runStartedAt < RUN_TIMEOUT_MS) {
      return "正在检查中，请等待当前检查完成。";
    }
    const covered = Math.min(Math.max(session.totalAnswers, 1), 5);
    // Fire asynchronously without holding command.run open
    void runObservation($, proj, covered, true, pRes.data.toggleEpoch[CLIENT_KEY]);
    return `已发起手动后台检查（覆盖最近最多 ${covered} 轮，自动计数保持 ${session.completedTurns}/5）。`;
  }

  if (args === "memory") {
    return handleMemoryList($, proj);
  }
  if (args.startsWith("memory edit ")) {
    const rest = args.slice("memory edit ".length).trim();
    const m = rest.match(/^(\d+)\s+([\s\S]+)$/);
    if (!m || !m[1] || !m[2]) return "用法：/ysk memory edit <编号> <新内容>";
    return handleMemoryEdit($, proj, m[1], m[2]);
  }
  if (args === "forget" || args.startsWith("forget ")) {
    const sub = args.slice("forget".length).trim();
    return handleForget($, proj, sub);
  }

  // Numeric actions 0-6
  const numMatch = args.match(/^([0-6])(?:\s+([\s\S]*))?$/);
  if (numMatch) {
    const code = numMatch[1] as "0" | "1" | "2" | "3" | "4" | "5" | "6";
    const extra = (numMatch[2] ?? "").trim();
    if (extra && code !== "3" && code !== "6") {
      return `操作 ${code} 不接受附加文本。只有 3（讨论）和 6（判断错误）可附带说明。`;
    }
    return handleReminderAction($, code, extra);
  }

  return "未知子命令。可用：/ysk [on|off|status|check|0-6|memory|memory edit <编号> <新内容>|forget <编号|confirm|cancel>]";
}

// ---------- Mod Entrypoint ----------

export function register(on: any) {
  on("session.start", async ($: any, e: any, next: any) => {
    await syncSessionIdentity($, typeof e?.cwd === "string" ? e.cwd : "");
    try {
      await $.command.register({
        name: "ysk",
        description: "会话提醒：开关、状态、检查、反馈与记忆管理",
        argumentHint: "[on|off|status|check|0-6|memory|forget]",
      });
    } catch {}
    return next(e);
  });

  on("classic.SessionStart", { source: ["clear", "resume", "fork"] }, async ($: any, e: any, next: any) => {
    const cwd = typeof e?.cwd === "string" ? e.cwd : session.cwd;
    let sid = "";
    try {
      const idVal = await $.session.id();
      if (typeof idVal === "string") sid = idVal;
    } catch {}
    session = createEmptySession(sid, cwd);
    $.ui.invalidate("ui.render");
    return next(e);
  });

  on("turn.complete", async ($: any, e: any, next: any) => {
    const result = await next(e);

    // Only count normal completed main-agent turns
    if (e?.agentId !== undefined || e?.isAborted || (e?.reason && e.reason !== "answer")) {
      return result;
    }

    await syncSessionIdentity($, typeof e?.cwd === "string" ? e.cwd : session.cwd);

    // Deduplicate repeated turn events when turnId is present
    const turnId = typeof e?.turnId === "string" ? e.turnId : "";
    if (turnId) {
      if (session.seenTurnIds.includes(turnId)) return result;
      session.seenTurnIds.push(turnId);
      if (session.seenTurnIds.length > 50) session.seenTurnIds.shift();
    }

    const proj = await resolveProject($, session.cwd);
    if (!proj) return result;

    const root = await getDataRoot($);
    const pRes = await readProjectStore($, root, proj);
    if (!pRes.ok || !pRes.data.enabled[CLIENT_KEY]) {
      return result;
    }

    session.totalAnswers += 1;
    session.completedTurns += 1;

    const nowMs = await getNowMs($);
    const isBusy = session.running && nowMs - session.runStartedAt < RUN_TIMEOUT_MS;
    if (!isBusy && session.completedTurns >= 5) {
      const covered = session.completedTurns;
      session.completedTurns = 0;
      void runObservation($, proj, covered, false, pRes.data.toggleEpoch[CLIENT_KEY]);
    }

    return result;
  });

  on("command.run", { command: "ysk" }, async ($: any, e: any) => {
    await syncSessionIdentity($, typeof e?.cwd === "string" ? e.cwd : session.cwd);
    const text = await handleYskCommand($, typeof e?.args === "string" ? e.args : "");
    return { text, isTextDisplayOnly: true };
  });

  on("ui.render", { component: "AbovePrompt" }, async ($: any, e: any, next: any) => {
    const item = session.activeReminder;
    if (!item || item.closed) {
      return next(e);
    }
    const { Box, Text, Button } = $.ui.resolve(e);
    const targetId = item.id;
    const isAlert = item.tag === "alert";
    const header = `${isAlert ? "⚑ 注意" : "💡 你应该知道"} · ${item.title}`;

    const mkBtn = (key: string, label: string, hotkey: string, action: "0" | "1" | "2" | "3" | "4" | "5" | "6") =>
      Button({
        key: `ysk-${targetId}-${key}`,
        label,
        hotkey,
        plain: true,
        onPress: async () => {
          const msg = await handleReminderAction($, action, "", targetId);
          if (msg) $.ui.toast(truncateChars(msg.replace(/\n+/g, " "), 180));
        },
      });

    const buttons = item.expanded
      ? [
          mkBtn("toggle", "收起", "1", "1"),
          mkBtn("known", "已知", "2", "2"),
          mkBtn("discuss", "讨论", "3", "3"),
          mkBtn("helpful", "有帮助", "4", "4"),
          mkBtn("not-helpful", "没帮助", "5", "5"),
          mkBtn("wrong", "判断错误", "6", "6"),
          mkBtn("close", "关闭", "0", "0"),
        ]
      : [
          mkBtn("toggle", "展开", "1", "1"),
          mkBtn("known", "已知", "2", "2"),
          mkBtn("discuss", "讨论", "3", "3"),
          mkBtn("close", "关闭", "0", "0"),
        ];

    const children: any[] = [
      Text({ bold: true, color: isAlert ? "yellow" : "cyan", children: [header] }),
      Text({ wrap: "wrap", children: [item.body] }),
    ];

    if (item.expanded) {
      children.push(Text({ dimColor: true, wrap: "wrap", children: [item.detail] }));
    }

    if (item.feedback) {
      children.push(Text({ dimColor: true, children: [`已反馈：${item.feedback}`] }));
    }

    children.push(
      Box({
        flexDirection: "row",
        columnGap: 2,
        children: buttons,
      })
    );

    return Box({
      flexDirection: "column",
      borderStyle: "round",
      paddingX: 1,
      children,
    });
  });
}
