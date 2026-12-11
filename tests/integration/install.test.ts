import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { runCli, type CliIO } from "../../src/cli";
import { pluginId, pluginName } from "../../src/config";
import { applySwitch, entryPath, installPackage, marketplaceDir, readInstallation, uninstallAll } from "../../src/install";
import { effectiveClientSwitch } from "../../src/runtime";
import { openState } from "../../src/storage/sqlite";

const repoRoot = resolve(import.meta.dir, "..", "..");

function makeFakeBundle(dir: string, binContent = "#!/bin/sh\necho ok\n"): string {
  mkdirSync(dir, { recursive: true });
  cpSync(join(repoRoot, "plugins", "antigravity"), join(dir, "antigravity"), { recursive: true });
  cpSync(join(repoRoot, "plugins", "claude-code"), join(dir, "claude-code"), { recursive: true });
  cpSync(join(repoRoot, "plugins", "codex"), join(dir, "codex"), { recursive: true });
  cpSync(join(repoRoot, "plugins", "marketplaces", ".claude-plugin"), join(dir, ".claude-plugin"), { recursive: true });
  cpSync(join(repoRoot, "plugins", "marketplaces", ".agents"), join(dir, ".agents"), { recursive: true });
  for (const client of ["antigravity", "claude-code", "codex"]) {
    const bin = join(dir, client, "runtime", "ysk");
    mkdirSync(dirname(bin), { recursive: true });
    writeFileSync(bin, binContent);
    chmodSync(bin, 0o755);
  }
  return dir;
}

function writeFakeClients(
  binDir: string,
  opts: { claudeFailInstall?: boolean; codexCorruptCacheOnce?: boolean; codexFailRemoveOnce?: boolean } = {},
): void {
  mkdirSync(binDir, { recursive: true });

  // Fake agy
  writeFileSync(join(binDir, "agy"), "#!/bin/sh\necho 'agy 1.5.28'\n");
  chmodSync(join(binDir, "agy"), 0o755);

  // Fake claude (updates CLAUDE_CONFIG_DIR/settings.json or <cwd>/.claude/settings.local.json)
  const fakeClaude = `#!/usr/bin/env bun
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("2.1.332"); process.exit(0); }
if (${opts.claudeFailInstall ? "true" : "false"} && args[1] === "install") {
  console.log(JSON.stringify({ outcome: "failed", message: "simulated install failure" }));
  process.exit(1);
}
if (args[0] === "plugin" && (args[1] === "enable" || args[1] === "disable")) {
  const on = args[1] === "enable";
  const scopeIdx = args.indexOf("--scope");
  const scope = scopeIdx >= 0 ? args[scopeIdx + 1] : "user";
  const file = scope === "user"
    ? join(process.env.CLAUDE_CONFIG_DIR!, "settings.json")
    : join(process.cwd(), ".claude", "settings.local.json");
  mkdirSync(dirname(file), { recursive: true });
  const cur = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  cur.enabledPlugins = cur.enabledPlugins || {};
  cur.enabledPlugins[args[2]!] = on;
  writeFileSync(file, JSON.stringify(cur, null, 2) + "\\n");
}
console.log(JSON.stringify({ outcome: "ok" }));
`;
  writeFileSync(join(binDir, "claude"), fakeClaude);
  chmodSync(join(binDir, "claude"), 0o755);

  // Fake codex（真实维护插件缓存与 marketplace 标记，remove 时真实清理）
  const markerFile = join(binDir, ".codex-corrupt-once");
  const failRemoveFile = join(binDir, ".codex-fail-remove-once");
  if (opts.codexCorruptCacheOnce) writeFileSync(markerFile, "1");
  if (opts.codexFailRemoveOnce) writeFileSync(failRemoveFile, "1");
  const fakeCodex = `#!/usr/bin/env bun
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const cache = join(process.env.CODEX_HOME!, "plugins", "cache", "${pluginName}", "${pluginName}", "0.2.0");
const mktMarker = join(process.env.CODEX_HOME!, "plugins", ".marketplace-${pluginName}");
if (args[0] === "--version") { console.log("codex-cli 0.175.0"); process.exit(0); }
if (args[0] === "plugin" && args[1] === "marketplace" && args[2] === "add") {
  mkdirSync(join(process.env.CODEX_HOME!, "plugins"), { recursive: true });
  writeFileSync(mktMarker, args[3] || "");
  process.exit(0);
}
if (args[0] === "plugin" && args[1] === "add") {
  const mkt = join(process.env.YSK_DATA_DIR!, "marketplace", "codex");
  mkdirSync(cache, { recursive: true });
  cpSync(mkt, cache, { recursive: true });
  if (existsSync(${JSON.stringify(markerFile)})) {
    rmSync(${JSON.stringify(markerFile)}, { force: true });
    writeFileSync(join(cache, "runtime", "ysk"), "#!/bin/sh\\necho corrupted-v3\\n");
  }
  process.exit(0);
}
if (args[0] === "plugin" && args[1] === "remove") {
  if (existsSync(${JSON.stringify(failRemoveFile)})) {
    rmSync(${JSON.stringify(failRemoveFile)}, { force: true });
    console.error("simulated remove error");
    process.exit(1);
  }
  rmSync(cache, { recursive: true, force: true });
  process.exit(0);
}
if (args[0] === "plugin" && args[1] === "marketplace" && args[2] === "remove") {
  rmSync(mktMarker, { force: true });
  process.exit(0);
}
process.exit(0);
`;
  writeFileSync(join(binDir, "codex"), fakeCodex);
  chmodSync(join(binDir, "codex"), 0o755);
}

describe("install / enable / disable / rollback / full uninstall", () => {
  let root: string;
  let savedEnv: Record<string, string | undefined>;
  const envKeys = ["HOME", "PATH", "YSK_DATA_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "ANTIGRAVITY_CONFIG_DIR"];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ysk-install-test-"));
    savedEnv = Object.fromEntries(envKeys.map(k => [k, process.env[k]]));
    const home = join(root, "home");
    const fakeBin = join(root, "fake-bin");
    mkdirSync(home, { recursive: true });
    writeFakeClients(fakeBin);
    process.env.HOME = home;
    process.env.YSK_DATA_DIR = join(root, "data");
    process.env.CLAUDE_CONFIG_DIR = join(home, ".claude");
    process.env.CODEX_HOME = join(home, ".codex");
    process.env.ANTIGRAVITY_CONFIG_DIR = join(home, ".gemini", "config");
    process.env.PATH = `${fakeBin}:${savedEnv.PATH ?? "/usr/bin:/bin"}`;
  });

  afterEach(() => {
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    rmSync(root, { recursive: true, force: true });
  });

  test("rejects plugin bundle with mismatched binary hashes", async () => {
    const bundle = makeFakeBundle(join(root, "bad-bundle"));
    writeFileSync(join(bundle, "codex", "runtime", "ysk"), "#!/bin/sh\necho tampered\n");
    await expect(installPackage(bundle)).rejects.toThrow(/哈希不一致/);
  });

  test("first install leaves all 3 clients OFF and does not create global agy symlink", async () => {
    const bundle = makeFakeBundle(join(root, "bundle-v1"));
    const report = await installPackage(bundle);
    expect(report.ok).toBe(true);

    const record = readInstallation();
    expect(record?.clients).toEqual(["antigravity", "claude-code", "codex"]);
    expect(record?.agyGlobalLink).toBeNull();
    expect(record?.agyProjectLinks).toEqual([]);
    expect(lstatSync(entryPath()).isSymbolicLink()).toBe(true);
    expect(existsSync(join(process.env.ANTIGRAVITY_CONFIG_DIR!, "plugins", pluginName))).toBe(false);

    const claudeCfg = JSON.parse(readFileSync(join(process.env.CLAUDE_CONFIG_DIR!, "settings.json"), "utf8"));
    expect(claudeCfg.enabledPlugins[pluginId]).toBe(false);
    const codexCfg = readFileSync(join(process.env.CODEX_HOME!, "config.toml"), "utf8");
    expect(codexCfg).toContain("enabled = false");
  });

  test("first install cleans up partial native registration and records retryable cleanupClients when cleanup fails", async () => {
    const codexCache = join(process.env.CODEX_HOME!, "plugins", "cache", pluginName, pluginName, "0.2.0");
    const codexMktMarker = join(process.env.CODEX_HOME!, "plugins", `.marketplace-${pluginName}`);

    // 1. 首次安装 Codex 校验失败 -> 立即清理真实缓存与市场注册
    writeFakeClients(join(root, "fake-bin"), { codexCorruptCacheOnce: true });
    const bundle = makeFakeBundle(join(root, "bundle-first-fail"));
    const report = await installPackage(bundle);
    expect(report.ok).toBe(false);
    expect(report.lines.join("\n")).toContain("codex：已清理失败安装残留");
    expect(existsSync(codexCache)).toBe(false);
    expect(existsSync(codexMktMarker)).toBe(false);
    expect(readInstallation()?.clients).toEqual(["antigravity", "claude-code"]);
    expect(readInstallation()?.cleanupClients).toEqual([]);

    // 2. 清理本身也失败时 -> 登记到 cleanupClients，后续 ysk uninstall 重试并彻底清除残留
    writeFakeClients(join(root, "fake-bin"), { codexCorruptCacheOnce: true, codexFailRemoveOnce: true });
    const report2 = await installPackage(bundle);
    expect(report2.ok).toBe(false);
    expect(report2.lines.join("\n")).toContain("已登记待 ysk uninstall 重试");
    expect(existsSync(codexCache)).toBe(true);
    expect(readInstallation()?.cleanupClients).toEqual(["codex"]);

    const retryUn = await uninstallAll();
    expect(retryUn.ok).toBe(true);
    expect(existsSync(codexCache)).toBe(false);
    expect(existsSync(codexMktMarker)).toBe(false);
    expect(readInstallation()).toBeNull();
  });

  test("per-project enable creates agy symlink and idempotently maintains 3-client .gitignore files", async () => {
    const bundle = makeFakeBundle(join(root, "bundle-v1"));
    expect((await installPackage(bundle)).ok).toBe(true);

    const proj = join(root, "proj-a");
    mkdirSync(join(proj, ".agents"), { recursive: true });
    writeFileSync(join(proj, ".agents", ".gitignore"), "existing-rule\n");
    // Trust proj in Codex config
    mkdirSync(process.env.CODEX_HOME!, { recursive: true });
    writeFileSync(
      join(process.env.CODEX_HOME!, "config.toml"),
      `[projects."${proj}"]\ntrust_level = "trusted"\n\n[plugins."${pluginId}"]\nenabled = false\n`,
    );

    const db = openState(process.env.YSK_DATA_DIR!);
    try {
      const r1 = await applySwitch({ db, enable: true, global: false, root: proj });
      expect(r1.ok).toBe(true);

      // Re-run enable to verify .gitignore idempotency
      const r2 = await applySwitch({ db, enable: true, global: false, root: proj });
      expect(r2.ok).toBe(true);

      const agyDir = join(proj, ".agents", "plugins", pluginName);
      expect(lstatSync(agyDir).isDirectory()).toBe(true);
      expect(readFileSync(join(agyDir, "hooks.json"), "utf8")).toContain(join(marketplaceDir(), "antigravity", "runtime", "ysk"));

      const agentsIgnore = readFileSync(join(proj, ".agents", ".gitignore"), "utf8");
      expect(agentsIgnore).toBe(`existing-rule\nplugins/${pluginName}\n`);

      const claudeIgnore = readFileSync(join(proj, ".claude", ".gitignore"), "utf8");
      expect(claudeIgnore).toBe("settings.local.json\n");

      const codexIgnore = readFileSync(join(proj, ".codex", ".gitignore"), "utf8");
      expect(codexIgnore).toBe("config.toml\n");

      // Disable removes agy stub directory but preserves .gitignore
      const d = await applySwitch({ db, enable: false, global: false, root: proj });
      expect(d.ok).toBe(true);
      expect(existsSync(agyDir)).toBe(false);
      expect(readFileSync(join(proj, ".agents", ".gitignore"), "utf8")).toBe(`existing-rule\nplugins/${pluginName}\n`);
    } finally {
      db.close();
    }
  });

  test("does not append config.toml to .codex/.gitignore when .codex/config.toml is already git-tracked", async () => {
    const bundle = makeFakeBundle(join(root, "bundle-v1"));
    expect((await installPackage(bundle)).ok).toBe(true);

    const repo = join(root, "git-proj");
    mkdirSync(join(repo, ".codex"), { recursive: true });
    writeFileSync(join(repo, ".codex", "config.toml"), "# tracked project config\n");
    execFileSync("git", ["init", "-q", repo]);
    execFileSync("git", ["-C", repo, "add", ".codex/config.toml"]);

    writeFileSync(
      join(process.env.CODEX_HOME!, "config.toml"),
      `[projects."${repo}"]\ntrust_level = "trusted"\n\n[plugins."${pluginId}"]\nenabled = false\n`,
    );

    const db = openState(process.env.YSK_DATA_DIR!);
    try {
      const r = await applySwitch({ db, enable: true, global: false, root: repo, only: "codex" });
      expect(r.ok).toBe(true);
      expect(existsSync(join(repo, ".codex", ".gitignore"))).toBe(false);
    } finally {
      db.close();
    }
  });

  test("global enable + single-project single-client disable + upgrade rollback + full uninstall non-resurrection", async () => {
    const bundleV1 = makeFakeBundle(join(root, "bundle-v1"), "#!/bin/sh\necho v1\n");
    writeFileSync(join(bundleV1, "antigravity", "VERSION"), "v1");
    expect((await installPackage(bundleV1)).ok).toBe(true);

    const proj1 = join(root, "proj-1");
    const proj2 = join(root, "proj-2");
    mkdirSync(proj1, { recursive: true });
    mkdirSync(proj2, { recursive: true });
    writeFileSync(
      join(process.env.CODEX_HOME!, "config.toml"),
      `[projects."${proj1}"]\ntrust_level = "trusted"\n[projects."${proj2}"]\ntrust_level = "trusted"\n\n[plugins."${pluginId}"]\nenabled = false\n`,
    );

    const db = openState(process.env.YSK_DATA_DIR!);
    try {
      // Global enable
      expect((await applySwitch({ db, enable: true, global: true, root: proj1 })).ok).toBe(true);
      const agyGlobal = join(process.env.ANTIGRAVITY_CONFIG_DIR!, "plugins", pluginName);
      expect(lstatSync(agyGlobal).isDirectory()).toBe(true);
      expect(existsSync(join(agyGlobal, "hooks.json"))).toBe(true);

      // Single-project single-client disable for codex in proj1
      expect((await applySwitch({ db, enable: false, global: false, root: proj1, only: "codex" })).ok).toBe(true);
      expect(effectiveClientSwitch(db, proj1, "codex").enabled).toBe(false);
      expect(effectiveClientSwitch(db, proj1, "claude-code").enabled).toBe(true);
      expect(effectiveClientSwitch(db, proj1, "antigravity").enabled).toBe(true);
      expect(effectiveClientSwitch(db, proj2, "codex").enabled).toBe(true);

      // Also enable project-level agy symlinks in both proj1 & proj2
      expect((await applySwitch({ db, enable: true, global: false, root: proj1, only: "antigravity" })).ok).toBe(true);
      expect((await applySwitch({ db, enable: true, global: false, root: proj2, only: "antigravity" })).ok).toBe(true);
    } finally {
      db.close();
    }

    // Upgrade v2 succeeds and preserves user-level enabled switches
    const bundleV2 = makeFakeBundle(join(root, "bundle-v2"), "#!/bin/sh\necho v2\n");
    writeFileSync(join(bundleV2, "antigravity", "VERSION"), "v2");
    expect((await installPackage(bundleV2)).ok).toBe(true);
    expect(readFileSync(join(marketplaceDir(), "antigravity", "VERSION"), "utf8")).toBe("v2");
    expect(JSON.parse(readFileSync(join(process.env.CLAUDE_CONFIG_DIR!, "settings.json"), "utf8")).enabledPlugins[pluginId]).toBe(true);

    // Failed upgrade v3 triggers rollback of BOTH marketplace AND already-updated codex native cache back to v2
    writeFakeClients(join(root, "fake-bin"), { claudeFailInstall: true });
    const bundleV3 = makeFakeBundle(join(root, "bundle-v3"), "#!/bin/sh\necho v3\n");
    writeFileSync(join(bundleV3, "antigravity", "VERSION"), "v3");
    writeFileSync(join(bundleV3, "codex", "VERSION"), "v3");
    const failedUpgrade = await installPackage(bundleV3);
    expect(failedUpgrade.ok).toBe(false);
    expect(failedUpgrade.lines.join("\n")).toContain("回滚");
    expect(readFileSync(join(marketplaceDir(), "antigravity", "VERSION"), "utf8")).toBe("v2");
    const codexCachedBin = join(process.env.CODEX_HOME!, "plugins", "cache", pluginName, pluginName, "0.2.0", "runtime", "ysk");
    expect(readFileSync(codexCachedBin, "utf8")).toContain("echo v2");

    // Partially-mutated failing client rollback: codex mutates cache then fails SHA-256 check -> MUST still roll back codex cache to v2
    writeFakeClients(join(root, "fake-bin"), { codexCorruptCacheOnce: true });
    const failedCodexHash = await installPackage(bundleV3);
    expect(failedCodexHash.ok).toBe(false);
    expect(failedCodexHash.lines.join("\n")).toContain("codex 已回滚到上一版本");
    expect(readFileSync(codexCachedBin, "utf8")).toContain("echo v2");

    // Restore healthy fake claude/codex
    writeFakeClients(join(root, "fake-bin"));

    // CLI rejects ALL uninstall arguments (--client, --client=codex, unknown typos) and unsupported userMarkdown
    const out: string[] = [];
    const io: CliIO = {
      print: t => out.push(t),
      readSecret: async () => "sk-secret-123456",
      readStdin: async () => "sk-stdin-abcdef",
    };
    const partialCode = await runCli(["uninstall", "--client", "codex"], io);
    expect(partialCode).toBe(1);
    expect(out.join("")).toContain("不支持单端卸载");

    out.length = 0;
    expect(await runCli(["uninstall", "--client=codex"], io)).toBe(1);
    expect(out.join("")).toContain("不支持单端卸载");

    out.length = 0;
    expect(await runCli(["uninstall", "--unknown-flag"], io)).toBe(1);
    expect(out.join("")).toContain("不接受额外参数");

    out.length = 0;
    expect(await runCli(["config", "observer", "--agy-output-mode", "userMarkdown"], io)).toBe(1);
    expect(out.join("")).toContain("不支持 userMarkdown");

    // Save config before full uninstall using shorthand `--protocol r` & verify `--client agy` works
    out.length = 0;
    const agyToggle = await runCli(["disable", "--client", "agy", "--path", proj2], io);
    expect(agyToggle).toBe(0);
    expect(existsSync(join(proj2, ".agents", "plugins", pluginName))).toBe(false);
    expect(await runCli(["enable", "--client", "agy", "--path", proj2], io)).toBe(0);
    expect(existsSync(join(proj2, ".agents", "plugins", pluginName))).toBe(true);

    out.length = 0;
    const cfgCode = await runCli(
      [
        "config",
        "set",
        "--protocol",
        "r",
        "--base-url",
        "https://api.example.com/v1",
        "--model",
        "gpt-5.4-mini",
        "--api-key-stdin",
      ],
      io,
    );
    expect(cfgCode).toBe(0);
    expect(out.join("")).toContain("openai-responses");
    expect(out.join("")).not.toContain("sk-stdin-abcdef");
    expect(out.join("")).toContain("sk-s***ef");

    // Full uninstall removes global + both project agy symlinks, marketplace, entry link, installation.json
    const un = await uninstallAll();
    expect(un.ok).toBe(true);
    expect(existsSync(join(process.env.ANTIGRAVITY_CONFIG_DIR!, "plugins", pluginName))).toBe(false);
    expect(existsSync(join(proj1, ".agents", "plugins", pluginName))).toBe(false);
    expect(existsSync(join(proj2, ".agents", "plugins", pluginName))).toBe(false);
    expect(existsSync(marketplaceDir())).toBe(false);
    expect(existsSync(entryPath())).toBe(false);
    expect(readInstallation()).toBeNull();
    expect(existsSync(join(process.env.YSK_DATA_DIR!, "config.json"))).toBe(true);

    // Reinstall does NOT resurrect old agy links and starts OFF
    expect((await installPackage(bundleV2)).ok).toBe(true);
    expect(existsSync(join(process.env.ANTIGRAVITY_CONFIG_DIR!, "plugins", pluginName))).toBe(false);
    expect(existsSync(join(proj1, ".agents", "plugins", pluginName))).toBe(false);
    expect(existsSync(join(proj2, ".agents", "plugins", pluginName))).toBe(false);
    expect(JSON.parse(readFileSync(join(process.env.CLAUDE_CONFIG_DIR!, "settings.json"), "utf8")).enabledPlugins[pluginId]).toBe(false);
  });
});
