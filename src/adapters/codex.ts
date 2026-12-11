import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { normalizeRoot, pluginId, pluginName, YskError } from "../config";
import type { ConversationEvent, SourceRole } from "../core/contracts";
import {
  codexEnabledFrom,
  codexHome,
  createReader,
  formatSingleLineBlock,
  omitBinary,
  ownPluginTable,
  pluginSwitchFromFiles,
  type ClientAdapter,
  type HookInput,
  type HookOutput,
} from "./shared";

const payloadSchema = z
  .object({
    session_id: z.string().min(1),
    cwd: z.string().min(1),
    transcript_path: z.string().nullish(),
    hook_event_name: z.enum(["PostToolUse", "Stop"]),
    turn_id: z.string().nullish(),
    last_assistant_message: z.string().nullish(),
    last_agent_message: z.string().nullish(),
    tool_use_id: z.string().nullish(),
  })
  .loose();

export function parseCodexHook(raw: unknown): HookInput | null {
  const parsed = payloadSchema.safeParse(raw);
  if (!parsed.success) return null;
  const d = parsed.data;
  return {
    event: d.hook_event_name,
    sessionId: d.session_id,
    root: normalizeRoot(d.cwd),
    transcriptPath: d.transcript_path || null,
    turnId: d.turn_id ?? null,
    lastAssistantMessage: d.last_assistant_message ?? d.last_agent_message ?? undefined,
    toolCallId: d.tool_use_id ?? undefined,
  };
}

const joinText = (content: unknown): string =>
  typeof content === "string" ? content : Array.isArray(content) ? content.map((b: any) => b?.text ?? "").join("") : "";

// 解开 Codex exec 工具输出的 JSON 分段，还原真实换行与退出码
function unwrapToolOutput(output: unknown): string {
  const parts: any[] = Array.isArray(output) ? output : [{ text: joinText(output) }];
  return parts
    .map(part => {
      let block: unknown;
      try {
        block = JSON.parse(part?.text);
      } catch {
        return part?.text ?? "";
      }
      const chunk = (block as { status?: unknown; value?: unknown } | null)?.status
        ? (block as { value: unknown }).value
        : block;
      const c = chunk as { output?: unknown; exit_code?: unknown } | null;
      return typeof c?.output !== "string" || typeof c.exit_code !== "number"
        ? (part?.text ?? "")
        : `[exit_code ${c.exit_code}]\n${c.output}`;
    })
    .map(text => text.replace(/\n+$/, ""))
    .join("\n");
}

function codexLine(o: any, line: number, sessionKey: string, ctx: { turnId: string | null }): ConversationEvent[] {
  if (o.type === "turn_context") {
    ctx.turnId = o.payload?.turn_id ?? ctx.turnId;
    return [];
  }
  const p = o.payload ?? {};
  const mk = (id: string, role: SourceRole, content: string, extra: Partial<ConversationEvent> = {}): ConversationEvent => ({
    sessionKey,
    turnId: ctx.turnId,
    order: line,
    id,
    role,
    content: omitBinary(content),
    locator: `${line}`,
    ...extra,
  });

  switch (p.type) {
    case "message": {
      const text = joinText(p.content);
      if (!text || text.trimStart().startsWith("<environment_context>")) return [];
      if (p.role === "user") return [mk(p.id || String(line), "user", text)];
      if (p.role === "assistant") return [mk(p.id || String(line), "assistant", text)];
      return [];
    }
    case "function_call":
      return [mk(p.call_id || `fc:${line}`, "toolCall", p.arguments ?? "", { toolCallId: p.call_id, toolName: p.name })];
    case "custom_tool_call":
      return [mk(p.call_id || `ctc:${line}`, "toolCall", p.input ?? "", { toolCallId: p.call_id, toolName: p.name })];
    case "local_shell_call":
      return [mk(p.call_id || `lsc:${line}`, "toolCall", JSON.stringify(p.action ?? {}), { toolCallId: p.call_id, toolName: "local_shell" })];
    case "function_call_output":
    case "custom_tool_call_output":
    case "local_shell_call_output":
      return p.call_id ? [mk(`${p.call_id}:result`, "toolResult", unwrapToolOutput(p.output), { toolCallId: p.call_id })] : [];
    default:
      return [];
  }
}

const reader = createReader(codexLine, o => o?.type === "turn_context" || o?.type === "response_item");

// ---------- TOML 安全读写（保留注释与其他条目，往返一致性校验） ----------

type Toml = Record<string, any>;
const readText = (path: string): string => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
};
const parseToml = (text: string): Toml => Bun.TOML.parse(text) as Toml;

export function withCodexPluginEnabled(text: string, on: boolean): string | null {
  if (/^\s*plugins\s*(=|\.)/m.test(text)) return null;
  const lines = text.split("\n");
  const head = `[plugins."${pluginId}"]`;
  const table = `${head}\nenabled = ${on}\n`;
  if (ownPluginTable(text) === undefined) {
    return text ? text + (text.endsWith("\n") ? "\n" : "\n\n") + table : table;
  }
  const heads = lines.flatMap((l, i) => (l.replace(/#.*$/, "").trim() === head ? [i] : []));
  if (heads.length !== 1) return null;
  const at = heads[0]!;
  const end = lines.findIndex((l, i) => i > at && /^\s*\[/.test(l));
  const keys = lines.flatMap((l, i) => (i > at && (end < 0 || i < end) && /^\s*enabled\s*=/.test(l) ? [i] : []));
  if (keys.length > 1) return null;
  if (!keys.length) {
    lines.splice(at + 1, 0, `enabled = ${on}`);
    return lines.join("\n");
  }
  const next = lines[keys[0]!]!.replace(/=\s*(true|false)/, `= ${on}`);
  lines[keys[0]!] = next;
  return lines.join("\n");
}

function stripOwnPlugin(o: Toml, other: Toml): string {
  const copy = structuredClone(o);
  const table = copy.plugins as Record<string, unknown> | undefined;
  if (table) {
    delete table[pluginId];
    if (!Object.keys(table).length && !other.plugins) delete copy.plugins;
  }
  return JSON.stringify(copy);
}

export function writeCodexPluginEnabled(path: string, on: boolean): void {
  const text = readText(path);
  if (codexEnabledFrom(text) === on) return;
  let before: Toml;
  try {
    before = parseToml(text);
  } catch {
    throw new YskError("config", `${path} 不是有效的 TOML 配置，原文件未修改`);
  }
  const candidate = withCodexPluginEnabled(text, on);
  if (candidate === null) {
    throw new YskError("config", `${path} 中本插件条目写法无法安全修改，原文件未修改`);
  }
  let after: Toml | undefined;
  let kept = false;
  try {
    after = parseToml(candidate);
    kept = stripOwnPlugin(before, after) === stripOwnPlugin(after, before);
  } catch {
    kept = false;
  }
  const own = after && ownPluginTable(candidate);
  if (!kept || !own || own.enabled !== on) {
    throw new YskError("config", `${path} 合并前后其他字段不一致，原文件未修改`);
  }
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, candidate, { mode: existsSync(path) ? statSync(path).mode & 0o777 : 0o644 });
  renameSync(tmp, path);
}

export function codexDiagnostics(root: string): { hooksFeature: boolean; hooksTrusted: boolean; projectTrusted: boolean } {
  const text = readText(join(codexHome(), "config.toml"));
  let parsed: Toml = {};
  try {
    parsed = parseToml(text);
  } catch {
    /* ignore */
  }
  const norm = normalizeRoot(root);
  const projectTrusted = Object.entries(parsed.projects ?? {}).some(
    ([k, v]) => (v as { trust_level?: string } | undefined)?.trust_level === "trusted" && normalizeRoot(k) === norm,
  );
  return {
    hooksFeature: parsed.features?.hooks === true,
    hooksTrusted: new RegExp(`\\[hooks\\.state\\."[^"]*${pluginName}[^"]*"`).test(text),
    projectTrusted,
  };
}

export const codex: ClientAdapter = {
  client: "codex",
  parseHook: parseCodexHook,
  read: (path, sessionKey, start) => reader(path, sessionKey, start),
  isFinalTurnEvent: input => input.event === "Stop",
  isDisplayPoint: input => input.event === "Stop",
  canDisplayInteractive: () => true,
  nativeSwitchOf: root => {
    const norm = normalizeRoot(root);
    return pluginSwitchFromFiles([join(norm, ".codex", "config.toml"), join(codexHome(), "config.toml")], codexEnabledFrom);
  },
  // P0 实测：Codex TUI 会将 systemMessage 中的 \n 折叠为单段，使用 ｜ 分隔保持清晰可读
  format: (out: HookOutput): string =>
    out.reminder ? JSON.stringify({ systemMessage: formatSingleLineBlock(out.reminder) }) : "{}",
};
