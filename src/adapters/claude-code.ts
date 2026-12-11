import { join } from "node:path";
import { z } from "zod";
import { normalizeRoot } from "../config";
import type { ConversationEvent, SourceRole } from "../core/contracts";
import {
  claudeConfigDir,
  claudeEnabledFrom,
  createReader,
  formatMultilineBlock,
  omitBinary,
  pluginSwitchFromFiles,
  type ClientAdapter,
  type HookInput,
  type HookOutput,
} from "./shared";

const payloadSchema = z
  .object({
    session_id: z.string().min(1),
    cwd: z.string().min(1),
    transcript_path: z.string().optional(),
    hook_event_name: z.enum(["PostToolUse", "Stop"]),
    last_assistant_message: z.string().optional(),
    tool_use_id: z.string().optional(),
  })
  .loose();

export function parseClaudeHook(raw: unknown): HookInput | null {
  const parsed = payloadSchema.safeParse(raw);
  if (!parsed.success) return null;
  const d = parsed.data;
  return {
    event: d.hook_event_name,
    sessionId: d.session_id,
    root: normalizeRoot(d.cwd),
    transcriptPath: d.transcript_path || null,
    turnId: null,
    lastAssistantMessage: d.last_assistant_message,
    toolCallId: d.tool_use_id,
  };
}

const wrappers = /^(<system-reminder>|<task-notification>|<command-name>|<command-message>|<local-command-stdout>)/;
const isWrapper = (text: string) => wrappers.test(text.trimStart());
const textOf = (content: unknown): string =>
  typeof content === "string" ? content : Array.isArray(content) ? content.map((b: any) => b?.text ?? "").join("") : "";

function claudeLine(o: any, line: number, sessionKey: string): ConversationEvent[] {
  if (o.isSidechain || o.isMeta) return [];
  const m = o.message ?? {};
  const base = { sessionKey, turnId: typeof o.promptId === "string" ? o.promptId : null, order: line };
  const mk = (i: number, role: SourceRole, content: string, extra: Partial<ConversationEvent> = {}): ConversationEvent => ({
    ...base,
    id: `${o.uuid ?? line}:${i}`,
    role,
    content: omitBinary(content),
    locator: `${line}:${i}`,
    ...extra,
  });

  const blocks: any[] = Array.isArray(m.content) ? m.content : [];
  if (m.role === "user") {
    if (typeof m.content === "string") return isWrapper(m.content) ? [] : [mk(0, "user", m.content)];
    return blocks.flatMap((b, i) =>
      b?.type === "tool_result"
        ? [mk(i, "toolResult", textOf(b.content), { toolCallId: b.tool_use_id })]
        : b?.type === "text" && !isWrapper(b.text ?? "")
          ? [mk(i, "user", b.text)]
          : [],
    );
  }
  if (m.role === "assistant") {
    if (typeof m.content === "string") return m.content.trim() ? [mk(0, "assistant", m.content)] : [];
    return blocks.flatMap((b, i) =>
      b?.type === "text" && (b.text ?? "").trim()
        ? [mk(i, "assistant", b.text)]
        : b?.type === "tool_use"
          ? [mk(i, "toolCall", JSON.stringify(b.input ?? {}), { toolCallId: b.id, toolName: b.name })]
          : [],
    );
  }
  return [];
}

const reader = createReader(claudeLine, o => o?.type === "user" || o?.type === "assistant");

export const claudeCode: ClientAdapter = {
  client: "claude-code",
  parseHook: parseClaudeHook,
  read: (path, sessionKey, start) => reader(path, sessionKey, start),
  isFinalTurnEvent: input => input.event === "Stop",
  isDisplayPoint: input => input.event === "Stop",
  canDisplayInteractive: () => true,
  waitsForFlush: true,
  nativeSwitchOf: root => {
    const norm = normalizeRoot(root);
    return pluginSwitchFromFiles(
      [
        join(norm, ".claude", "settings.local.json"),
        join(norm, ".claude", "settings.json"),
        join(claudeConfigDir(), "settings.json"),
      ],
      claudeEnabledFrom,
    );
  },
  format: (out: HookOutput): string =>
    out.reminder ? JSON.stringify({ systemMessage: formatMultilineBlock(out.reminder) }) : "{}",
};
