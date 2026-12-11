import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";

export type Client = "antigravity" | "claude-code" | "codex";
export const clients: readonly Client[] = ["antigravity", "claude-code", "codex"];
export const pluginName = "plugin-you-should-know";
export const pluginId = `${pluginName}@${pluginName}`;

export type Protocol = "openai-chat" | "openai-responses" | "anthropic-messages";
export const protocols: readonly Protocol[] = ["openai-chat", "openai-responses", "anthropic-messages"];
export type AuthStyle = "auto" | "x-api-key" | "bearer";
export type ConfirmMode = "single" | "two-stage";

export type ErrorKind =
  | "config"
  | "auth"
  | "limit"
  | "timeout"
  | "network"
  | "invalid"
  | "storage"
  | "budget"
  | "oversize";

export class YskError extends Error {
  constructor(
    readonly kind: ErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "YskError";
  }
}

export function dataDir(): string {
  if (process.env.YSK_DATA_DIR) return resolve(process.env.YSK_DATA_DIR);
  const home = process.env.HOME || homedir();
  const base = process.env.XDG_DATA_HOME || join(home, ".local", "share");
  return join(base, pluginName);
}

// 统一项目身份：先 realpath，再向上定位最近的 Git 仓库根，确保仓库子目录与根目录命中同一开关和项目配置
export function normalizeRoot(path: string): string {
  const full = resolve(path);
  let real: string;
  try {
    real = realpathSync.native(full);
  } catch {
    real = full;
  }
  let cur = real;
  for (;;) {
    if (existsSync(join(cur, ".git"))) return cur;
    const parent = dirname(cur);
    if (parent === cur) return real;
    cur = parent;
  }
}

export const allowedEndpoint = (baseUrl: string): boolean =>
  /^https:\/\//i.test(baseUrl) || /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/i.test(baseUrl);

export const modelConfigSchema = z
  .object({
    protocol: z.enum(["openai-chat", "openai-responses", "anthropic-messages"]),
    baseUrl: z.string().url().refine(allowedEndpoint, "接口地址必须是 HTTPS 或本机回环地址"),
    model: z.string().min(1, "模型名不能为空"),
    apiKey: z.string().min(1, "API 密钥不能为空"),
    authStyle: z.enum(["auto", "x-api-key", "bearer"]).default("auto"),
    timeoutMs: z.number().int().min(1000).max(60_000).default(15_000),
    temperature: z.number().min(0).max(2).optional(),
    reasoningEffort: z.enum(["none", "low", "medium", "high"]).optional(),
  })
  .strict();

export type ModelConfig = z.infer<typeof modelConfigSchema>;
export type ModelConfigInput = z.input<typeof modelConfigSchema>;

export const observerPatchSchema = z
  .object({
    language: z.string().min(1).max(32).optional(),
    waitMs: z.number().int().min(0).max(15_000).optional(),
    maxChecksPerHour: z.number().int().min(1).max(200).optional(),
    minIntervalSec: z.number().int().min(0).max(3600).optional(),
    confirmMode: z.enum(["single", "two-stage"]).optional(),
    agyOutputMode: z.enum(["errorMessage", "userMarkdown"]).optional(),
  })
  .strict();

export type ObserverPatch = z.infer<typeof observerPatchSchema>;

export interface ObserverConfig {
  language: string;
  waitMs: number;
  maxChecksPerHour: number;
  minIntervalSec: number;
  confirmMode: ConfirmMode;
  agyOutputMode: "errorMessage" | "userMarkdown";
}

export const defaultObserverConfig: ObserverConfig = {
  language: "auto",
  waitMs: 3_000,
  maxChecksPerHour: 20,
  minIntervalSec: 120,
  confirmMode: "single",
  agyOutputMode: "errorMessage",
};

const globalFileSchema = z
  .object({
    model: modelConfigSchema.nullable().optional(),
    observer: observerPatchSchema.optional(),
  })
  .strict();

const projectEntrySchema = z
  .object({
    model: modelConfigSchema.nullable().optional(),
    observer: observerPatchSchema.optional(),
  })
  .strict();

const projectsFileSchema = z.record(z.string().min(1), projectEntrySchema);

export type GlobalConfigFile = z.infer<typeof globalFileSchema>;
export type ProjectConfigEntry = z.infer<typeof projectEntrySchema>;
export type ProjectsConfigFile = z.infer<typeof projectsFileSchema>;

export interface ResolvedConfig {
  model: ModelConfig | null;
  modelSource: "project" | "global" | null;
  observer: ObserverConfig;
  observerSource: "project" | "global" | "default";
}

function readJson<S extends z.ZodType>(path: string, schema: S, fallback: z.output<S>, repair = false): z.output<S> {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if (repair || (error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw new YskError("config", `配置文件无法读取：${path}`);
  }
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  if (repair) return fallback;
  throw new YskError("config", `配置文件内容无效（${path}）：${parsed.error.issues.map(i => i.message).join("；")}`);
}

function writeSecureJson(dir: string, filename: string, value: unknown): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = join(dir, filename);
  const tmp = `${target}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, target);
}

export function readGlobalConfig(dir: string = dataDir(), repair = false): GlobalConfigFile {
  return readJson(join(dir, "config.json"), globalFileSchema, {}, repair);
}

export function readProjectsConfig(dir: string = dataDir(), repair = false): ProjectsConfigFile {
  return readJson(join(dir, "projects.json"), projectsFileSchema, {}, repair);
}

export function resolveConfig(root?: string, dir: string = dataDir()): ResolvedConfig {
  const globalCfg = readGlobalConfig(dir);
  const projectsCfg = root ? readProjectsConfig(dir) : {};
  const projectCfg = root ? projectsCfg[normalizeRoot(root)] : undefined;

  // 模型入口按整组整体覆盖，绝不跨层拼接字段
  const model = projectCfg?.model ?? globalCfg.model ?? null;
  const modelSource = projectCfg?.model ? "project" : globalCfg.model ? "global" : null;

  // 观察行为参数按字段局部覆盖
  const hasGlobalObs = !!globalCfg.observer && Object.keys(globalCfg.observer).length > 0;
  const hasProjectObs = !!projectCfg?.observer && Object.keys(projectCfg.observer).length > 0;
  const observer: ObserverConfig = {
    ...defaultObserverConfig,
    ...(globalCfg.observer ?? {}),
    ...(projectCfg?.observer ?? {}),
  };
  const observerSource = hasProjectObs ? "project" : hasGlobalObs ? "global" : "default";

  return { model, modelSource, observer, observerSource };
}

export function checkedModelConfig(input: ModelConfigInput): ModelConfig {
  const parsed = modelConfigSchema.safeParse(input);
  if (!parsed.success) {
    throw new YskError("config", parsed.error.issues.map(i => `${i.path.join(".") || "配置"}：${i.message}`).join("；"));
  }
  return parsed.data;
}

export function checkedObserverPatch(input: ObserverPatch): ObserverPatch {
  const parsed = observerPatchSchema.safeParse(input);
  if (!parsed.success) {
    throw new YskError("config", parsed.error.issues.map(i => `${i.path.join(".") || "观察参数"}：${i.message}`).join("；"));
  }
  return parsed.data;
}

export function setGlobalModel(model: ModelConfigInput, dir: string = dataDir()): ModelConfig {
  const checked = checkedModelConfig(model);
  const cur = readGlobalConfig(dir, true);
  writeSecureJson(dir, "config.json", { ...cur, model: checked });
  return checked;
}

export function setProjectModel(root: string, model: ModelConfigInput, dir: string = dataDir()): ModelConfig {
  const checked = checkedModelConfig(model);
  const key = normalizeRoot(root);
  const cur = readProjectsConfig(dir, true);
  writeSecureJson(dir, "projects.json", { ...cur, [key]: { ...(cur[key] ?? {}), model: checked } });
  return checked;
}

export function unsetProjectModel(root: string, dir: string = dataDir()): boolean {
  const key = normalizeRoot(root);
  const cur = readProjectsConfig(dir, true);
  const entry = cur[key];
  if (!entry?.model) return false;
  const nextEntry: ProjectConfigEntry = { ...entry };
  delete nextEntry.model;
  const next: ProjectsConfigFile = { ...cur };
  if (Object.keys(nextEntry).length === 0) delete next[key];
  else next[key] = nextEntry;
  writeSecureJson(dir, "projects.json", next);
  return true;
}

export function setGlobalObserver(patch: ObserverPatch, dir: string = dataDir()): ObserverConfig {
  const checked = checkedObserverPatch(patch);
  const cur = readGlobalConfig(dir, true);
  const observer = { ...(cur.observer ?? {}), ...checked };
  writeSecureJson(dir, "config.json", { ...cur, observer });
  return { ...defaultObserverConfig, ...observer };
}

export function setProjectObserver(root: string, patch: ObserverPatch, dir: string = dataDir()): ObserverConfig {
  const checked = checkedObserverPatch(patch);
  const key = normalizeRoot(root);
  const cur = readProjectsConfig(dir, true);
  const entry = cur[key] ?? {};
  const observer = { ...(entry.observer ?? {}), ...checked };
  writeSecureJson(dir, "projects.json", { ...cur, [key]: { ...entry, observer } });
  return resolveConfig(key, dir).observer;
}

export function maskSecret(secret: string): string {
  if (!secret) return "(未设置)";
  if (secret.length <= 6) return "***";
  const prefix = secret.slice(0, Math.min(4, secret.length - 3));
  const suffix = secret.slice(-2);
  return `${prefix}***${suffix}`;
}
