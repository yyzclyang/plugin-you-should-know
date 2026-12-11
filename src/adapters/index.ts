import type { Client } from "../config";
import { antigravity } from "./antigravity";
import { claudeCode } from "./claude-code";
import { codex } from "./codex";
import type { ClientAdapter } from "./shared";

export const adapters: Record<Client, ClientAdapter> = {
  antigravity,
  "claude-code": claudeCode,
  codex,
};

export * from "./shared";
export { detectAntigravityInteractive, isFinalPostInvocation, isInteractiveAntigravityArgs, splitCommandArgs } from "./antigravity";
export { codexDiagnostics, withCodexPluginEnabled, writeCodexPluginEnabled } from "./codex";
