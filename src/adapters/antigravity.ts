import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { z } from "zod";
import { normalizeRoot } from "../config";
import type { ConversationEvent } from "../core/contracts";
import {
  createReader,
  formatMultilineBlock,
  omitBinary,
  type ClientAdapter,
  type FormatOptions,
  type HookInput,
  type HookOutput,
} from "./shared";

const payloadSchema = z
  .object({
    conversationId: z.string().min(1),
    cwd: z.string().min(1).optional(),
    workspacePaths: z.array(z.string().min(1)).optional(),
    transcriptPath: z.string().optional(),
    hookEventName: z.enum(["PreInvocation", "PostInvocation", "PostToolUse", "Stop"]),
    invocationNum: z.number().int().optional(),
    initialNumSteps: z.number().int().optional(),
    toolCall: z.object({ id: z.string().optional(), name: z.string().optional() }).loose().optional(),
  })
  .loose();

export function parseAntigravityHook(raw: unknown): HookInput | null {
  const parsed = payloadSchema.safeParse(raw);
  if (!parsed.success) return null;
  const d = parsed.data;
  const rootPath = d.cwd ?? d.workspacePaths?.[0];
  if (!rootPath) return null;
  return {
    event: d.hookEventName,
    sessionId: d.conversationId,
    root: normalizeRoot(rootPath),
    transcriptPath: d.transcriptPath || null,
    turnId: null,
    toolCallId: d.toolCall?.id,
    invocationNum: d.invocationNum,
    initialNumSteps: d.initialNumSteps,
  };
}

// 拆分命令行参数（保留引号内容），用于准确识别 --prompt=... 等形式
export function splitCommandArgs(cmdline: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (let i = 0; i < cmdline.length; i++) {
    const ch = cmdline[i]!;
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        out.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

const headlessFlags = new Set([
  "-p",
  "--print",
  "--prompt",
  "--output-format",
  "--input-format",
  "--json-schema",
  "--print-timeout",
]);

const headlessSubcommands = new Set([
  "acp",
  "plugin",
  "plugins",
  "mcp",
  "conversations",
  "models",
  "usage",
  "help",
  "login",
  "logout",
  "install",
  "update",
  "changelog",
  "agent",
  "agents",
  "remote-control",
  "mic-serve",
]);

export interface ProcessInfo {
  pid: number;
  ppid: number;
  tty: string;
  args: string;
}

export function readMacProcess(pid: number): ProcessInfo | null {
  try {
    const out = execFileSync("ps", ["-o", "pid=,ppid=,tty=,args=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+([\s\S]+)$/.exec(out);
    if (!m) return null;
    return { pid: Number(m[1]), ppid: Number(m[2]), tty: m[3]!, args: m[4]! };
  } catch {
    return null;
  }
}

export function isInteractiveAntigravityArgs(tty: string, args: string): boolean {
  if (!tty || tty === "??" || tty === "?") return false;
  const tokens = splitCommandArgs(args);
  if (!tokens.length) return false;
  const bin = basename(tokens[0]!).toLowerCase();
  if (bin !== "antigravity" && bin !== "agy") return false;

  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok === "--") break;
    const eq = tok.indexOf("=");
    const flag = eq >= 0 ? tok.slice(0, eq) : tok;
    if (headlessFlags.has(flag)) return false;
    // 子命令只检查非选项的首个位置词（排除跟在值型选项后面的值）
    if (!tok.startsWith("-") && headlessSubcommands.has(tok)) return false;
  }
  return true;
}

// 沿父进程链定位最近的 agy / antigravity 进程；未知或无法确认时一律返回 false（保守仅落 Inbox）
export function detectAntigravityInteractive(
  inspect: (pid: number) => ProcessInfo | null = readMacProcess,
  startPid: number = process.ppid,
): boolean {
  let pid = startPid;
  const visited = new Set<number>();
  for (let depth = 0; depth < 12 && pid > 1 && !visited.has(pid); depth++) {
    visited.add(pid);
    const info = inspect(pid);
    if (!info) return false;
    const first = splitCommandArgs(info.args)[0];
    if (first) {
      const bin = basename(first).toLowerCase();
      if (bin === "antigravity" || bin === "agy") {
        return isInteractiveAntigravityArgs(info.tty, info.args);
      }
    }
    pid = info.ppid;
  }
  return false;
}

// 仅当本次调用（step_index >= initialNumSteps）最新 PLANNER_RESPONSE 无 tool_calls 且有正文时，才是整轮交付终态
export function isFinalPostInvocation(transcriptPath: string | null, initialNumSteps: number | undefined): boolean {
  if (!transcriptPath || typeof initialNumSteps !== "number" || !existsSync(transcriptPath)) return false;
  let text: string;
  try {
    text = readFileSync(transcriptPath, "utf8");
  } catch {
    return false;
  }
  let latestPlanner: any = null;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let o: any;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof o.step_index === "number" && o.step_index >= initialNumSteps && o.type === "PLANNER_RESPONSE") {
      latestPlanner = o;
    }
  }
  if (!latestPlanner) return false;
  const hasTools = Array.isArray(latestPlanner.tool_calls) && latestPlanner.tool_calls.length > 0;
  const hasContent = typeof latestPlanner.content === "string" && latestPlanner.content.trim().length > 0;
  return !hasTools && hasContent;
}

// 剥离 <USER_REQUEST> 包装以呈现更干净的用户原话（非标准格式原样保留）
function cleanUserRequest(content: string): string {
  const m = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(content);
  return m ? m[1]!.trim() : content;
}

function agyLine(o: any, line: number, sessionKey: string): ConversationEvent[] {
  // 跳过宿主与插件自身注入的系统/错误步，防止自激
  if (o.source === "SYSTEM_SDK" || o.source === "SYSTEM" || o.type === "ERROR_MESSAGE" || o.type === "SYSTEM_MESSAGE") {
    return [];
  }
  const order = typeof o.step_index === "number" ? o.step_index + 1 : line;
  const base = { sessionKey, turnId: null, order, locator: `step:${o.step_index ?? line}` };

  if (o.type === "USER_INPUT" && typeof o.content === "string") {
    const text = cleanUserRequest(o.content);
    return text ? [{ ...base, id: `agy:${order}:user`, role: "user", content: omitBinary(text) }] : [];
  }

  if (o.type === "PLANNER_RESPONSE") {
    const out: ConversationEvent[] = [];
    if (typeof o.content === "string" && o.content.trim()) {
      out.push({ ...base, id: `agy:${order}:assistant`, role: "assistant", content: omitBinary(o.content) });
    }
    if (Array.isArray(o.tool_calls)) {
      o.tool_calls.forEach((tc: any, idx: number) => {
        out.push({
          ...base,
          id: `agy:${order}:call:${idx}`,
          role: "toolCall",
          content: omitBinary(JSON.stringify(tc.args ?? {})),
          toolName: typeof tc.name === "string" ? tc.name : undefined,
        });
      });
    }
    return out;
  }

  if (o.type === "GENERIC" && typeof o.content === "string") {
    return [{ ...base, id: `agy:${order}:result`, role: "toolResult", content: omitBinary(o.content) }];
  }
  return [];
}

const reader = createReader(
  agyLine,
  o => o?.type === "USER_INPUT" || o?.type === "PLANNER_RESPONSE" || o?.type === "GENERIC",
);

export const antigravity: ClientAdapter = {
  client: "antigravity",
  parseHook: parseAntigravityHook,
  read: (path, sessionKey, start) => reader(path, sessionKey, start),
  isFinalTurnEvent: input => input.event === "PostInvocation" && isFinalPostInvocation(input.transcriptPath, input.initialNumSteps),
  isDisplayPoint: input =>
    (input.event === "PostInvocation" && isFinalPostInvocation(input.transcriptPath, input.initialNumSteps)) ||
    (input.event === "PreInvocation" && input.invocationNum === 0),
  canDisplayInteractive: opts => opts?.interactive ?? detectAntigravityInteractive(),
  format: (out: HookOutput, opts?: FormatOptions): string => {
    if (!out.reminder) return "{}";
    const interactive = opts?.interactive ?? detectAntigravityInteractive();
    if (!interactive) return "{}";
    const text = formatMultilineBlock(out.reminder);
    // agy 1.5.28 的 metadata.user_markdown 会触发宿主 protojson panic，在宿主修复前始终走已验证的 errorMessage 路径
    return JSON.stringify({
      injectSteps: [{ errorMessage: { userMessage: text } }],
    });
  },
};
