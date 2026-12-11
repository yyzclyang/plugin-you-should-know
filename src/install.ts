import type { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import {
  antigravityConfigDir,
  claudeConfigDir,
  claudeEnabledFrom,
  codexDiagnostics,
  codexEnabledFrom,
  codexHome,
  runClient,
  writeCodexPluginEnabled,
  type ClientCommand,
} from "./adapters";
import { clients, dataDir, normalizeRoot, pluginId, pluginName, YskError, type Client } from "./config";
import { setClientGlobal, setProjectSwitch } from "./storage/repo";

export interface InstallReport {
  ok: boolean;
  lines: string[];
}

const installationSchema = z
  .object({
    marketplace: z.string(),
    entry: z.string(),
    clients: z.array(z.enum(["antigravity", "claude-code", "codex"])),
    cleanupClients: z.array(z.enum(["claude-code", "codex"])).default([]),
    agyGlobalLink: z.string().nullable().default(null),
    agyProjectLinks: z.array(z.string()).default([]),
  })
  .strict();

export type Installation = z.infer<typeof installationSchema>;

export const marketplaceDir = (dir: string = dataDir()) => join(dir, "marketplace");
export const entryPath = () => join(process.env.HOME || homedir(), ".local", "bin", "ysk");
const recordPath = (dir: string = dataDir()) => join(dir, "installation.json");

export function readInstallation(dir: string = dataDir()): Installation | null {
  try {
    return installationSchema.parse(JSON.parse(readFileSync(recordPath(dir), "utf8")));
  } catch {
    return null;
  }
}

export function saveInstallation(record: Installation | null, dir: string = dataDir()): void {
  if (!record) {
    rmSync(recordPath(dir), { force: true });
    return;
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(recordPath(dir), JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
}

const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const programOf = (mkt: string) => join(mkt, "antigravity", "runtime", "ysk");
const codexVersionOf = (mkt: string) =>
  (JSON.parse(readFileSync(join(mkt, "codex", ".codex-plugin", "plugin.json"), "utf8")) as { version: string }).version;
const codexCacheDir = (version: string) => join(codexHome(), "plugins", "cache", pluginName, pluginName, version);
const claudeUserSettings = () => join(claudeConfigDir(), "settings.json");
const codexUserConfig = () => join(codexHome(), "config.toml");

function pathExists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

function isSymlinkTo(linkPath: string, expectedTarget: string): boolean {
  try {
    return lstatSync(linkPath).isSymbolicLink() && readlinkSync(linkPath) === expectedTarget;
  } catch {
    return false;
  }
}

const agyMarker = ".ysk-managed";

function isManagedAgyStub(dirPath: string, expectedBin: string): boolean {
  try {
    if (lstatSync(dirPath).isSymbolicLink()) return false;
    const raw = JSON.parse(readFileSync(join(dirPath, agyMarker), "utf8")) as { binary?: string };
    return raw.binary === expectedBin;
  } catch {
    return false;
  }
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

// Antigravity 1.5.28 会忽略 plugins/ 下的目录或文件软链接，因此写入仅含 plugin.json + hooks.json 的轻量真实目录，直接调用共享二进制
function ensureAgyStub(dirPath: string, targetBin: string, legacyTarget: string): boolean {
  if (isSymlinkTo(dirPath, legacyTarget)) {
    rmSync(dirPath, { force: true });
  } else if (pathExists(dirPath) && !isManagedAgyStub(dirPath, targetBin)) {
    return false;
  }
  mkdirSync(dirPath, { recursive: true });
  const cmd = `${shellSingleQuote(targetBin)} _hook antigravity`;
  writeFileSync(join(dirPath, "plugin.json"), JSON.stringify({ name: pluginName }, null, 2) + "\n");
  writeFileSync(
    join(dirPath, "hooks.json"),
    JSON.stringify(
      {
        [pluginName]: {
          PreInvocation: [{ type: "command", command: cmd, timeout: 20 }],
          PostInvocation: [{ type: "command", command: cmd, timeout: 20 }],
        },
      },
      null,
      2,
    ) + "\n",
  );
  writeFileSync(join(dirPath, agyMarker), JSON.stringify({ binary: targetBin }) + "\n");
  return true;
}

function removeOwnAgyStub(dirPath: string, expectedBin: string, legacyTarget: string): boolean {
  if (isSymlinkTo(dirPath, legacyTarget)) {
    rmSync(dirPath, { force: true });
    return true;
  }
  if (!isManagedAgyStub(dirPath, expectedBin)) return false;
  rmSync(dirPath, { recursive: true, force: true });
  return true;
}

function removeOwnSymlink(linkPath: string, expectedTarget: string): boolean {
  if (!isSymlinkTo(linkPath, expectedTarget)) return false;
  rmSync(linkPath, { force: true });
  return true;
}

// 幂等向 <dir>/.gitignore 追加单行忽略规则，不覆盖已有内容
export function ensureGitignoreEntry(dir: string, entry: string): void {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, ".gitignore");
  const cur = existsSync(file) ? readFileSync(file, "utf8") : "";
  const lines = cur.split("\n").map(l => l.trim());
  if (lines.includes(entry)) return;
  const next = cur ? (cur.endsWith("\n") ? `${cur}${entry}\n` : `${cur}\n${entry}\n`) : `${entry}\n`;
  writeFileSync(file, next);
}

function isGitTracked(root: string, relPath: string): boolean {
  try {
    execFileSync("git", ["-C", root, "ls-files", "--error-unmatch", relPath], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

// ---------- Claude Code & Codex 原生插件管理 ----------

function claudeOutcome(r: ClientCommand, settled: string[] = []): string | null {
  let j: { outcome?: string; message?: string; failureCode?: string } | null = null;
  try {
    j = JSON.parse(r.out.split("\n").at(-1)!);
  } catch {
    /* ignore */
  }
  if (j?.outcome === "ok" || (j?.outcome === "failed" && settled.includes(j.failureCode ?? ""))) return null;
  return j?.message ?? (r.err || (r.code === 0 ? null : `退出码 ${r.code}`));
}

const readClaudeEnabled = (path: string) => {
  try {
    return claudeEnabledFrom(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
};

const readCodexText = (path: string) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
};

async function setClaudeSwitch(scope: "user" | "local", on: boolean, cwd?: string): Promise<string | null> {
  const targetFile = scope === "user" ? claudeUserSettings() : join(cwd!, ".claude", "settings.local.json");
  if (readClaudeEnabled(targetFile) === on) return null;
  const r = await runClient("claude", ["plugin", on ? "enable" : "disable", pluginId, "--scope", scope, "--json"], cwd);
  const problem = claudeOutcome(r, ["already_in_goal_state"]);
  if (problem) return problem;
  const actual = readClaudeEnabled(targetFile);
  return actual === on || actual === undefined ? null : "写入后开关不是预期值";
}

function setCodexFileSwitch(path: string, on: boolean): string | null {
  try {
    writeCodexPluginEnabled(path, on);
    return null;
  } catch (error) {
    return (error as Error).message;
  }
}

// ---------- 安装与原子回滚 ----------

export async function installPackage(source: string, dir: string = dataDir()): Promise<InstallReport> {
  const required = [
    ".claude-plugin/marketplace.json",
    ".agents/plugins/marketplace.json",
    "antigravity/plugin.json",
    "antigravity/hooks.json",
    "antigravity/runtime/ysk",
    "claude-code/.claude-plugin/plugin.json",
    "claude-code/hooks/hooks.json",
    "claude-code/runtime/ysk",
    "codex/.codex-plugin/plugin.json",
    "codex/hooks/hooks.json",
    "codex/runtime/ysk",
  ];
  const missing = required.filter(p => !existsSync(join(source, p)));
  if (missing.length) {
    throw new YskError("config", `插件包不完整，缺少：${missing.join("、")}，请先运行 bun run build`);
  }

  const bins = [
    join(source, "antigravity", "runtime", "ysk"),
    join(source, "claude-code", "runtime", "ysk"),
    join(source, "codex", "runtime", "ysk"),
  ];
  for (const bin of bins) {
    try {
      accessSync(bin, constants.X_OK);
    } catch {
      throw new YskError("config", `${bin} 不可执行，请重新运行 bun run build`);
    }
  }
  const hashes = bins.map(sha256);
  if (hashes[0] !== hashes[1] || hashes[0] !== hashes[2]) {
    throw new YskError("config", "插件包中三端内置二进制哈希不一致，请重新运行 bun run build");
  }

  const prev = readInstallation(dir);
  const avail: Record<Client, boolean> = {
    antigravity: (await runClient("agy", ["--version"])).code >= 0,
    "claude-code": (await runClient("claude", ["--version"])).code >= 0,
    codex: (await runClient("codex", ["--version"])).code >= 0,
  };
  if (!clients.some(c => avail[c])) {
    return { ok: false, lines: ["本机未检测到 agy、claude 或 codex 命令，未做任何改动。"] };
  }

  const prevUserSwitch: Record<"claude-code" | "codex", boolean | null> = {
    "claude-code": readClaudeEnabled(claudeUserSettings()) ?? null,
    codex: codexEnabledFrom(readCodexText(codexUserConfig())) ?? null,
  };

  const mkt = marketplaceDir(dir);
  const staging = `${mkt}.staging`;
  const backup = `${mkt}.previous`;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  rmSync(staging, { recursive: true, force: true });
  rmSync(backup, { recursive: true, force: true });
  cpSync(source, staging, { recursive: true });
  if (existsSync(mkt)) renameSync(mkt, backup);
  renameSync(staging, mkt);

  const lines: string[] = [];
  const installed: Client[] = [];
  const broken: Client[] = [];
  const touched = new Set<"claude-code" | "codex">();

  // Antigravity：实体落在 marketplace/antigravity，安装阶段不写全局目录（默认关闭）
  if (avail.antigravity) {
    installed.push("antigravity");
    lines.push("antigravity：已就绪（默认关闭；在项目中运行 ysk enable 写入 .agents/plugins 入口）");
  } else {
    lines.push("antigravity：跳过（本机未检测到 agy 命令）");
  }

  // Claude Code
  if (avail["claude-code"]) {
    const keep = prevUserSwitch["claude-code"] ?? false;
    touched.add("claude-code");
    const problem =
      claudeOutcome(await runClient("claude", ["plugin", "marketplace", "add", mkt, "--json"])) ??
      claudeOutcome(await runClient("claude", ["plugin", "install", pluginId, "--scope", "user", "--json"])) ??
      (await setClaudeSwitch("user", keep));
    if (problem) {
      broken.push("claude-code");
      lines.push(`claude-code：安装失败（${problem}）`);
    } else {
      installed.push("claude-code");
      lines.push(`claude-code：已${prev?.clients.includes("claude-code") ? "更新" : "安装"}，用户级开关${keep ? "保持开启" : "关闭"}`);
    }
  } else {
    lines.push("claude-code：跳过（本机未检测到 claude 命令）");
    if (prev?.clients.includes("claude-code")) broken.push("claude-code");
  }

  // Codex
  if (avail.codex) {
    const keep = prevUserSwitch.codex ?? false;
    touched.add("codex");
    const addMkt = await runClient("codex", ["plugin", "marketplace", "add", mkt]);
    let problem: string | null = addMkt.code !== 0 ? addMkt.err || addMkt.out || `退出码 ${addMkt.code}` : null;
    if (!problem) {
      const addPlg = await runClient("codex", ["plugin", "add", pluginId]);
      if (addPlg.code !== 0) problem = addPlg.err || addPlg.out || `退出码 ${addPlg.code}`;
    }
    if (!problem) problem = setCodexFileSwitch(codexUserConfig(), keep);
    if (!problem) {
      const cachedBin = join(codexCacheDir(codexVersionOf(mkt)), "runtime", "ysk");
      if (existsSync(cachedBin) && sha256(cachedBin) !== hashes[0]) {
        problem = "Codex 缓存二进制与插件源哈希不一致";
      }
    }
    if (problem) {
      broken.push("codex");
      lines.push(`codex：安装失败（${problem}）`);
    } else {
      installed.push("codex");
      lines.push(`codex：已${prev?.clients.includes("codex") ? "更新" : "安装"}，用户级开关${keep ? "保持开启" : "关闭"}`);
    }
  } else {
    lines.push("codex：跳过（本机未检测到 codex 命令）");
    if (prev?.clients.includes("codex")) broken.push("codex");
  }

  // 若已有旧安装且本次更新出现已装端失败，回滚插件源并对所有已触碰过的客户端（含部分修改后失败的端）执行原生回滚与结果核验
  const needRollback = existsSync(backup) && broken.some(c => prev?.clients.includes(c));
  if (needRollback) {
    renameSync(mkt, staging);
    renameSync(backup, mkt);
    rmSync(staging, { recursive: true, force: true });
    const prevHash = sha256(programOf(mkt));
    const rollbackNotes: string[] = [];
    if (touched.has("claude-code")) {
      if (prev?.clients.includes("claude-code")) {
        const rbProblem =
          claudeOutcome(await runClient("claude", ["plugin", "marketplace", "add", mkt, "--json"])) ??
          claudeOutcome(await runClient("claude", ["plugin", "install", pluginId, "--scope", "user", "--json"])) ??
          (await setClaudeSwitch("user", prevUserSwitch["claude-code"] ?? false));
        rollbackNotes.push(rbProblem ? `claude-code 回滚异常（${rbProblem}）` : "claude-code 已回滚到上一版本");
      } else {
        const rbProblem =
          claudeOutcome(await runClient("claude", ["plugin", "uninstall", pluginId, "--scope", "user", "--json"]), [
            "not_installed",
            "not_installed_at_scope",
          ]) ??
          claudeOutcome(await runClient("claude", ["plugin", "marketplace", "remove", pluginName, "--json"]), [
            "not_configured",
          ]);
        rollbackNotes.push(rbProblem ? `claude-code 撤销异常（${rbProblem}）` : "claude-code 已撤销本次新增安装");
      }
    }
    if (touched.has("codex")) {
      if (prev?.clients.includes("codex")) {
        const rMkt = await runClient("codex", ["plugin", "marketplace", "add", mkt]);
        let rbProblem: string | null = rMkt.code !== 0 ? rMkt.err || rMkt.out || `退出码 ${rMkt.code}` : null;
        if (!rbProblem) {
          const rPlg = await runClient("codex", ["plugin", "add", pluginId]);
          if (rPlg.code !== 0) rbProblem = rPlg.err || rPlg.out || `退出码 ${rPlg.code}`;
        }
        if (!rbProblem) rbProblem = setCodexFileSwitch(codexUserConfig(), prevUserSwitch.codex ?? false);
        if (!rbProblem) {
          const cachedBin = join(codexCacheDir(codexVersionOf(mkt)), "runtime", "ysk");
          if (existsSync(cachedBin) && sha256(cachedBin) !== prevHash) {
            rbProblem = "Codex 回滚后缓存二进制哈希未恢复";
          }
        }
        rollbackNotes.push(rbProblem ? `codex 回滚异常（${rbProblem}）` : "codex 已回滚到上一版本");
      } else {
        const rRem = await runClient("codex", ["plugin", "remove", pluginId]);
        const rMkt = await runClient("codex", ["plugin", "marketplace", "remove", pluginName]);
        const rbProblem =
          rRem.code !== 0 && !/not installed/i.test(rRem.err)
            ? rRem.err || `退出码 ${rRem.code}`
            : rMkt.code !== 0 && !/not configured/i.test(rMkt.err)
              ? rMkt.err || `退出码 ${rMkt.code}`
              : null;
        rollbackNotes.push(rbProblem ? `codex 撤销异常（${rbProblem}）` : "codex 已撤销本次新增安装");
      }
    }
    lines.push("更新未全部完成，已回滚到上一份插件源。", ...rollbackNotes);
    return { ok: false, lines: [`插件源：${mkt}`, ...lines] };
  }
  rmSync(backup, { recursive: true, force: true });

  // 首次安装或增量新增端失败时（未触发整包回滚），清理这些新增失败端已经产生的半截原生注册；若清理也失败则登记到 cleanupClients 供 uninstall 重试
  const cleanupPending = new Set<"claude-code" | "codex">(
    (prev?.cleanupClients ?? []).filter(c => !installed.includes(c)),
  );
  for (const failedClient of broken) {
    if (prev?.clients.includes(failedClient)) continue;
    if (failedClient === "claude-code" && touched.has("claude-code")) {
      const rbProblem =
        claudeOutcome(await runClient("claude", ["plugin", "uninstall", pluginId, "--scope", "user", "--json"]), [
          "not_installed",
          "not_installed_at_scope",
        ]) ??
        claudeOutcome(await runClient("claude", ["plugin", "marketplace", "remove", pluginName, "--json"]), [
          "not_configured",
        ]);
      if (rbProblem) {
        cleanupPending.add("claude-code");
        lines.push(`claude-code：失败残留清理异常（${rbProblem}），已登记待 ysk uninstall 重试`);
      } else {
        cleanupPending.delete("claude-code");
        lines.push("claude-code：已清理失败安装残留");
      }
    } else if (failedClient === "codex" && touched.has("codex")) {
      const rRem = await runClient("codex", ["plugin", "remove", pluginId]);
      const rMkt = await runClient("codex", ["plugin", "marketplace", "remove", pluginName]);
      const rbProblem =
        rRem.code !== 0 && !/not installed/i.test(rRem.err)
          ? rRem.err || `退出码 ${rRem.code}`
          : rMkt.code !== 0 && !/not configured/i.test(rMkt.err)
            ? rMkt.err || `退出码 ${rMkt.code}`
            : null;
      if (rbProblem) {
        cleanupPending.add("codex");
        lines.push(`codex：失败残留清理异常（${rbProblem}），已登记待 ysk uninstall 重试`);
      } else {
        cleanupPending.delete("codex");
        lines.push("codex：已清理失败安装残留");
      }
    }
  }

  if (!installed.length) {
    rmSync(mkt, { recursive: true, force: true });
    if (cleanupPending.size > 0) {
      saveInstallation(
        {
          marketplace: mkt,
          entry: entryPath(),
          clients: [],
          cleanupClients: [...cleanupPending],
          agyGlobalLink: null,
          agyProjectLinks: [],
        },
        dir,
      );
    } else {
      saveInstallation(null, dir);
    }
    return { ok: false, lines: ["没有成功安装任何客户端。", ...lines] };
  }

  const binEntry = entryPath();
  const targetBin = programOf(mkt);
  if (!isSymlinkTo(binEntry, targetBin)) {
    if (pathExists(binEntry)) {
      lines.push(`终端入口 ${binEntry} 已被其他程序占用，未覆盖；可直接运行 ${targetBin}`);
    } else {
      mkdirSync(dirname(binEntry), { recursive: true });
      symlinkSync(targetBin, binEntry);
    }
  }

  const finalClients = [...new Set([...(prev?.clients ?? []), ...installed])];
  saveInstallation(
    {
      marketplace: mkt,
      entry: binEntry,
      clients: finalClients,
      cleanupClients: [...cleanupPending],
      agyGlobalLink: prev?.agyGlobalLink ?? null,
      agyProjectLinks: prev?.agyProjectLinks ?? [],
    },
    dir,
  );

  const onPath = (process.env.PATH ?? "").split(":").includes(dirname(binEntry));
  return {
    ok: broken.length === 0,
    lines: [
      `插件源：${mkt}`,
      ...lines,
      `终端入口：${binEntry}${onPath ? "" : "（尚未加入 PATH，可直接使用完整路径）"}`,
      ...(broken.length === 0 ? ["下一步：运行 ysk config set 配置模型，再到目标项目运行 ysk enable。"] : []),
    ],
  };
}

// ---------- 按项目 / 全局启停 ----------

export async function applySwitch(opts: {
  db: Database;
  enable: boolean;
  global: boolean;
  root: string;
  only?: Client;
  dir?: string;
}): Promise<InstallReport> {
  const dir = opts.dir ?? dataDir();
  const record = readInstallation(dir);
  if (!record?.clients.length) {
    return { ok: false, lines: ["尚未安装插件：请先在仓库中运行 bun run build 和 ./install.sh"] };
  }

  const targets = opts.only ? [opts.only] : record.clients;
  const normRoot = normalizeRoot(opts.root);
  const agyTarget = join(record.marketplace, "antigravity");
  const agyBin = programOf(record.marketplace);
  const lines: string[] = [];
  let ok = true;
  let agyGlobalLink = record.agyGlobalLink;
  const agyProjectLinks = new Set(record.agyProjectLinks);

  for (const client of targets) {
    if (!record.clients.includes(client)) {
      ok = false;
      lines.push(`${client}：未安装，跳过`);
      continue;
    }

    if (client === "antigravity") {
      if (opts.global) {
        const gDir = join(antigravityConfigDir(), "plugins", pluginName);
        if (opts.enable) {
          if (!ensureAgyStub(gDir, agyBin, agyTarget)) {
            ok = false;
            lines.push(`antigravity：${gDir} 已存在非本程序目录，未覆盖`);
            continue;
          }
          agyGlobalLink = gDir;
        } else {
          removeOwnAgyStub(gDir, agyBin, agyTarget);
          agyGlobalLink = null;
        }
        setClientGlobal(opts.db, "antigravity", opts.enable);
        lines.push(`antigravity：全局已${opts.enable ? "开启" : "关闭"}（${gDir}）`);
      } else {
        const pDir = join(normRoot, ".agents", "plugins", pluginName);
        if (opts.enable) {
          if (!ensureAgyStub(pDir, agyBin, agyTarget)) {
            ok = false;
            lines.push(`antigravity：${pDir} 已存在非本程序目录，未覆盖`);
            continue;
          }
          ensureGitignoreEntry(join(normRoot, ".agents"), `plugins/${pluginName}`);
          agyProjectLinks.add(pDir);
        } else {
          removeOwnAgyStub(pDir, agyBin, agyTarget);
          agyProjectLinks.delete(pDir);
        }
        setProjectSwitch(opts.db, normRoot, "antigravity", opts.enable ? "enabled" : "disabled");
        lines.push(`antigravity：项目已${opts.enable ? "开启" : "关闭"}（${pDir}）`);
      }
      continue;
    }

    if (client === "claude-code") {
      const problem = await setClaudeSwitch(opts.global ? "user" : "local", opts.enable, opts.global ? undefined : normRoot);
      if (problem) {
        ok = false;
        lines.push(`claude-code：写入失败（${problem}）`);
      } else {
        if (opts.global) setClientGlobal(opts.db, "claude-code", opts.enable);
        else {
          if (opts.enable) ensureGitignoreEntry(join(normRoot, ".claude"), "settings.local.json");
          setProjectSwitch(opts.db, normRoot, "claude-code", opts.enable ? "enabled" : "disabled");
        }
        lines.push(`claude-code：${opts.global ? "全局" : "项目"}已${opts.enable ? "开启" : "关闭"}`);
      }
      continue;
    }

    if (client === "codex") {
      if (!opts.global && opts.enable) {
        const diag = codexDiagnostics(normRoot);
        if (!diag.projectTrusted) {
          ok = false;
          lines.push(`codex：项目 ${normRoot} 尚未被 Codex 信任，请先在 Codex 中打开并信任该目录`);
          continue;
        }
      }
      const cfgPath = opts.global ? codexUserConfig() : join(normRoot, ".codex", "config.toml");
      const problem = setCodexFileSwitch(cfgPath, opts.enable);
      if (problem) {
        ok = false;
        lines.push(`codex：写入失败（${problem}）`);
      } else {
        if (opts.global) setClientGlobal(opts.db, "codex", opts.enable);
        else {
          if (opts.enable && !isGitTracked(normRoot, ".codex/config.toml")) {
            ensureGitignoreEntry(join(normRoot, ".codex"), "config.toml");
          }
          setProjectSwitch(opts.db, normRoot, "codex", opts.enable ? "enabled" : "disabled");
        }
        lines.push(`codex：${opts.global ? "全局" : "项目"}已${opts.enable ? "开启" : "关闭"}`);
      }
    }
  }

  saveInstallation({ ...record, agyGlobalLink, agyProjectLinks: [...agyProjectLinks].sort() }, dir);
  return { ok, lines };
}

// ---------- 全量卸载（单端停用统一使用 ysk disable --client） ----------

export async function uninstallAll(dir: string = dataDir()): Promise<InstallReport> {
  const record = readInstallation(dir);
  const allTargets: Client[] = [...new Set([...(record?.clients ?? []), ...(record?.cleanupClients ?? [])])];
  if (!record || !allTargets.length) {
    return { ok: true, lines: ["没有安装记录，未执行卸载操作。"] };
  }

  const lines: string[] = [];
  let ok = true;
  const agyTarget = join(record.marketplace, "antigravity");
  const agyBin = programOf(record.marketplace);
  const neutralDir = existsSync(dir) ? dir : homedir();

  for (const client of allTargets) {
    if (client === "antigravity") {
      let removed = 0;
      if (record.agyGlobalLink && removeOwnAgyStub(record.agyGlobalLink, agyBin, agyTarget)) removed++;
      for (const link of record.agyProjectLinks) {
        if (removeOwnAgyStub(link, agyBin, agyTarget)) removed++;
      }
      lines.push(`antigravity：已清理 ${removed} 个自建插件入口`);
    } else if (client === "claude-code") {
      const problem =
        (readClaudeEnabled(claudeUserSettings()) ? await setClaudeSwitch("user", false) : null) ??
        claudeOutcome(await runClient("claude", ["plugin", "uninstall", pluginId, "--scope", "user", "--json"], neutralDir), [
          "not_installed",
          "not_installed_at_scope",
        ]) ??
        claudeOutcome(await runClient("claude", ["plugin", "marketplace", "remove", pluginName, "--json"], neutralDir), [
          "not_configured",
        ]);
      if (problem) {
        ok = false;
        lines.push(`claude-code：卸载未完成（${problem}）`);
      } else {
        lines.push("claude-code：已卸载");
      }
    } else if (client === "codex") {
      const problem =
        (codexEnabledFrom(readCodexText(codexUserConfig())) ? setCodexFileSwitch(codexUserConfig(), false) : null) ??
        (await runClient("codex", ["plugin", "remove", pluginId]).then(r =>
          r.code === 0 || /not installed/i.test(r.err) ? null : r.err || r.out || `退出码 ${r.code}`,
        )) ??
        (await runClient("codex", ["plugin", "marketplace", "remove", pluginName]).then(r =>
          r.code === 0 || /not configured/i.test(r.err) ? null : r.err || r.out || `退出码 ${r.code}`,
        ));
      if (problem) {
        ok = false;
        lines.push(`codex：卸载未完成（${problem}）`);
      } else {
        lines.push("codex：已卸载");
      }
    }
  }

  if (ok) {
    rmSync(record.marketplace, { recursive: true, force: true });
    removeOwnSymlink(record.entry, programOf(record.marketplace));
    saveInstallation(null, dir);
    lines.push("已清理共享插件源与自建终端入口；模型配置、开关记录与收件箱历史已保留。");
  }
  return { ok, lines };
}
