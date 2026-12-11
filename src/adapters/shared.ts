import { closeSync, existsSync, openSync, readFileSync, readSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pluginId, pluginName, type Client } from "../config";
import { roleLabels, type ConversationEvent, type SourceRole } from "../core/contracts";

export type HookEvent = "PostToolUse" | "Stop" | "PreInvocation" | "PostInvocation";

export interface HookInput {
  event: HookEvent;
  sessionId: string;
  root: string;
  transcriptPath: string | null;
  turnId: string | null;
  lastAssistantMessage?: string;
  toolCallId?: string;
  invocationNum?: number;
  initialNumSteps?: number;
}

export interface CompactReminder {
  id: string;
  headline: string;
  impact: string;
  evidence: Array<{ role: SourceRole; quote: string }>;
}

export interface HookOutput {
  reminder?: CompactReminder;
}

export interface Normalized {
  events: ConversationEvent[];
  badLines: number;
}

export interface ReadStart {
  cursor: number;
  cursorLines: number;
  turnId: string | null;
}

export interface FormatOptions {
  interactive?: boolean;
  agyOutputMode?: "errorMessage" | "userMarkdown";
}

export interface NativeSwitch {
  enabled: boolean;
  source: string | null;
  problem?: string;
}

export interface ClientCommand {
  code: number;
  out: string;
  err: string;
}

export interface ClientAdapter {
  client: Client;
  parseHook(raw: unknown): HookInput | null;
  read(path: string, sessionKey: string, start?: ReadStart): ReadStart & Normalized;
  isFinalTurnEvent(input: HookInput): boolean;
  isDisplayPoint(input: HookInput): boolean;
  canDisplayInteractive(opts?: FormatOptions): boolean;
  format(out: HookOutput, opts?: FormatOptions): string;
  nativeSwitchOf?(root: string): NativeSwitch;
  waitsForFlush?: boolean;
}

// 剥离 ANSI 转义序列与 C0/C1 终端控制字符，确保任何来自原始日志的引文都不会向终端注入控制指令
const ansiEscape = /\u001b(?:\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;
const controlChars = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

export function sanitizeDisplay(s: string): string {
  return s.replace(ansiEscape, "").replace(controlChars, "");
}

const oneLine = (s: string, max: number) => {
  const clean = sanitizeDisplay(s).replace(/\s+/g, " ").trim();
  return clean.length > max ? clean.slice(0, max - 1) + "…" : clean;
};

function formatEvidenceList(evidence: CompactReminder["evidence"]): string {
  return evidence
    .slice(0, 2)
    .map(e => `[${roleLabels[e.role]}] "${oneLine(e.quote, 60)}"`)
    .join(" · ");
}

export function formatMultilineBlock(r: CompactReminder): string {
  return [
    `[You Should Know #${r.id}] ${oneLine(r.headline, 160)}`,
    `影响：${oneLine(r.impact, 160)}`,
    `证据：${formatEvidenceList(r.evidence)}`,
  ].join("\n");
}

export function formatSingleLineBlock(r: CompactReminder): string {
  return `[You Should Know #${r.id}] ${oneLine(r.headline, 140)} ｜ 影响：${oneLine(r.impact, 120)} ｜ 证据：${formatEvidenceList(r.evidence)}`;
}

// 明显二进制内容省略以节省上下文预算
const binaryChars = /[\u0000-\u0008\u000E-\u001F]/g;
export function omitBinary(text: string): string {
  const controls = text.match(binaryChars)?.length ?? 0;
  if (controls > Math.max(4, text.length / 200)) return "<二进制内容已省略>";
  return text;
}

// 增量按字节游标读取 JSONL：容忍末尾半行与坏行；文件变短时从头重建
export function createReader(
  parseLine: (o: any, line: number, sessionKey: string, ctx: { turnId: string | null }) => ConversationEvent[],
  known: (o: any) => boolean,
) {
  return function read(
    path: string,
    sessionKey: string,
    start: ReadStart = { cursor: 0, cursorLines: 0, turnId: null },
  ): ReadStart & Normalized {
    const out: ReadStart & Normalized = { ...start, events: [], badLines: 0 };
    if (!existsSync(path)) return out;
    const fd = openSync(path, "r");
    try {
      const fileSize = statSync(path).size;
      if (fileSize < out.cursor) Object.assign(out, { cursor: 0, cursorLines: 0, turnId: null });
      const length = fileSize - out.cursor;
      if (length <= 0) return out;
      const bytes = Buffer.alloc(length);
      readSync(fd, bytes, 0, length, out.cursor);
      const end = bytes.lastIndexOf(10);
      if (end < 0) return out;
      const body = bytes.subarray(0, end);
      const ctx = { turnId: out.turnId };
      const lines = body.toString("utf8").split("\n");
      lines.forEach((text, i) => {
        if (!text.trim()) return;
        let o: unknown;
        try {
          o = JSON.parse(text);
        } catch {
          out.badLines++;
          return;
        }
        if (known(o)) out.events.push(...parseLine(o, out.cursorLines + i + 1, sessionKey, ctx));
      });
      Object.assign(out, {
        cursor: out.cursor + end + 1,
        cursorLines: out.cursorLines + lines.length,
        turnId: ctx.turnId,
      });
    } finally {
      closeSync(fd);
    }
    return out;
  };
}

export const claudeConfigDir = () => process.env.CLAUDE_CONFIG_DIR || resolve(process.env.HOME || homedir(), ".claude");
export const codexHome = () => process.env.CODEX_HOME || resolve(process.env.HOME || homedir(), ".codex");
export const antigravityConfigDir = () =>
  process.env.ANTIGRAVITY_CONFIG_DIR || resolve(process.env.HOME || homedir(), ".gemini", "config");

const readTextOpt = (path: string): string | undefined => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

export function pluginSwitchFromFiles(
  files: string[],
  read: (text: string) => boolean | null | undefined,
): NativeSwitch {
  for (const path of files) {
    const text = readTextOpt(path);
    if (text === undefined) continue;
    const found = read(text);
    if (found === null) return { enabled: false, source: path, problem: "配置文件无法解析" };
    if (found !== undefined) return { enabled: found, source: path };
  }
  return { enabled: false, source: null };
}

const jsonc = /("(?:\\.|[^"\\])*")|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g;
export function claudeEnabledFrom(text: string): boolean | null | undefined {
  let parsed: { enabledPlugins?: Record<string, unknown> };
  try {
    parsed = JSON.parse(text.replace(jsonc, (m, str: string | undefined) => str ?? ""));
  } catch {
    return null;
  }
  const entry = Object.entries(parsed.enabledPlugins ?? {}).find(([key]) => key.startsWith(pluginName + "@"));
  return entry ? entry[1] !== false : undefined;
}

export function ownPluginTable(text: string): Record<string, unknown> | null | undefined {
  let plugins: unknown;
  try {
    plugins = (Bun.TOML.parse(text) as { plugins?: unknown }).plugins;
  } catch {
    return null;
  }
  const own = plugins && typeof plugins === "object" ? (plugins as Record<string, unknown>)[pluginId] : undefined;
  return own && typeof own === "object" ? (own as Record<string, unknown>) : undefined;
}

export const codexEnabledFrom = (text: string): boolean | null | undefined => {
  const own = ownPluginTable(text);
  return own == null ? own : typeof own.enabled === "boolean" ? own.enabled : undefined;
};

let cmdSeq = 0;
export async function runClient(binary: "claude" | "codex" | "agy", args: string[], cwd?: string): Promise<ClientCommand> {
  const base = join(tmpdir(), `ysk-cmd-${process.pid}-${cmdSeq++}`);
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn([binary, ...args], {
      cwd,
      env: process.env,
      stdin: "ignore",
      stdout: Bun.file(`${base}.out`),
      stderr: Bun.file(`${base}.err`),
    });
  } catch (error) {
    return { code: -1, out: "", err: `找不到 ${binary} 命令：${(error as Error).message}` };
  }
  const timer = setTimeout(() => proc.kill(9), 60_000);
  const code = await proc.exited;
  clearTimeout(timer);
  const take = (ext: string) => {
    try {
      return readFileSync(`${base}${ext}`, "utf8").trim().split("\n").slice(-5).join("\n");
    } catch {
      return "";
    } finally {
      rmSync(`${base}${ext}`, { force: true });
    }
  };
  return { code, out: take(".out"), err: take(".err") };
}
