#!/usr/bin/env bun
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

if (process.platform !== "darwin") {
  console.error(`当前仅支持 macOS（darwin），检测到平台：${process.platform}`);
  process.exit(1);
}

const root = resolve(import.meta.dir, "..");
const arch = process.arch;
const buildDir = join(root, "build");
const binaryPath = join(buildDir, "ysk");
const pkgDir = join(buildDir, "plugins", `darwin-${arch}`);

mkdirSync(buildDir, { recursive: true });
rmSync(pkgDir, { recursive: true, force: true });

const startedAt = Date.now();
const result = await Bun.build({
  entrypoints: [join(root, "src", "cli.ts")],
  compile: {
    outfile: binaryPath,
    autoloadDotenv: false,
    autoloadBunfig: false,
  },
  minify: false,
  sourcemap: "none",
});

// 清理 Bun 在当前目录可能留下的临时 .bun-build 文件
for (const name of readdirSync(root)) {
  if (name.endsWith(".bun-build")) rmSync(join(root, name), { force: true });
}

if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}

chmodSync(binaryPath, 0o755);

// 组装三端插件目录与本地插件源清单
mkdirSync(pkgDir, { recursive: true });
cpSync(join(root, "plugins", "antigravity"), join(pkgDir, "antigravity"), { recursive: true });
cpSync(join(root, "plugins", "claude-code"), join(pkgDir, "claude-code"), { recursive: true });
cpSync(join(root, "plugins", "codex"), join(pkgDir, "codex"), { recursive: true });
cpSync(join(root, "plugins", "marketplaces", ".claude-plugin"), join(pkgDir, ".claude-plugin"), { recursive: true });
cpSync(join(root, "plugins", "marketplaces", ".agents"), join(pkgDir, ".agents"), { recursive: true });

const targets = [
  join(pkgDir, "antigravity", "runtime", "ysk"),
  join(pkgDir, "claude-code", "runtime", "ysk"),
  join(pkgDir, "codex", "runtime", "ysk"),
];

for (const dest of targets) {
  mkdirSync(join(dest, ".."), { recursive: true });
  copyFileSync(binaryPath, dest);
  chmodSync(dest, 0o755);
}

const sha256 = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
const baseHash = sha256(binaryPath);
for (const dest of targets) {
  if (!existsSync(dest) || sha256(dest) !== baseHash) {
    console.error(`产物校验失败：${dest} 哈希与主二进制不一致`);
    process.exit(1);
  }
}

console.log(`构建完成（${Date.now() - startedAt}ms）：`);
console.log(`  二进制：${binaryPath}`);
console.log(`  插件包：${pkgDir}`);
console.log(`  SHA256：${baseHash.slice(0, 16)}...`);
