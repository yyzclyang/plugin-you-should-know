#!/usr/bin/env bun
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { formatEvalSummary, loadEvalFixtures, runEvalMode } from "../eval/run";
import { adapters, codexDiagnostics, sanitizeDisplay, type HookOutput } from "./adapters";
import {
  clients,
  dataDir,
  maskSecret,
  normalizeRoot,
  protocols,
  resolveConfig,
  setGlobalModel,
  setGlobalObserver,
  setProjectModel,
  setProjectObserver,
  unsetProjectModel,
  YskError,
  type AuthStyle,
  type Client,
  type ConfirmMode,
  type Protocol,
} from "./config";
import { categoryLabels, roleLabels, statusLabels, type Matter } from "./core/contracts";
import { applySwitch, installPackage, readInstallation, uninstallAll, type InstallReport } from "./install";
import { createProvider } from "./providers";
import { runHook } from "./hook";
import { effectiveClientSwitch, rowToMatter } from "./runtime";
import {
  addDiagnostic,
  countChecksSince,
  findSession,
  getObservation,
  listObservations,
  recentChecks,
  recentDiagnostics,
  registerJob,
  touchSession,
} from "./storage/repo";
import { openState } from "./storage/sqlite";
import { runWorker } from "./worker";

export interface CliIO {
  print(text: string): void;
  readSecret(prompt: string): Promise<string>;
  readStdin(): Promise<string>;
}

const usage = `用法：
  ysk config show [--project] [--path 目录]
  ysk config set [--project] [--path 目录] --protocol openai-chat(c)|openai-responses(r)|anthropic-messages(m) \\
      --base-url 地址 --model 模型 [--api-key-stdin] [--auth-style auto|x-api-key|bearer] [--timeout-ms 毫秒]
  ysk config unset --project [--path 目录]
  ysk config observer [--project] [--path 目录] [--language auto|zh-CN|en] [--wait-ms 0-15000] \\
      [--confirm-mode single|two-stage] [--max-checks-per-hour 次数] [--min-interval-sec 秒]

  ysk enable [--global] [--client antigravity(agy)|claude-code(claude,cc)|codex] [--path 目录]
  ysk disable [--global] [--client antigravity(agy)|claude-code(claude,cc)|codex] [--path 目录]
  ysk status [--path 目录]
  ysk inbox [--limit 条数] [--session 会话编号]
  ysk show <提醒编号>
  ysk check --client antigravity(agy)|claude-code(claude,cc)|codex --session 会话编号 [--transcript 记录路径] [--path 目录]
  ysk eval [--dataset 目录] [--confirm-mode single|two-stage|both] [--path 目录]
  ysk install <插件包目录>
  ysk uninstall`;

// 简写仅用于命令行用户输入，代码内部与配置文件一律使用规范全称
const cliClientAliases: Readonly<Record<string, Client>> = {
  agy: "antigravity",
  claude: "claude-code",
  cc: "claude-code",
};

const cliProtocolAliases: Readonly<Record<string, Protocol>> = {
  c: "openai-chat",
  r: "openai-responses",
  m: "anthropic-messages",
};

export function parseClient(v: string | undefined): Client {
  const key = v?.trim().toLowerCase();
  const mapped = key ? (cliClientAliases[key] ?? (clients.includes(key as Client) ? (key as Client) : null)) : null;
  if (!mapped) {
    throw new YskError("config", "--client 必须是 antigravity(agy) | claude-code(claude,cc) | codex");
  }
  return mapped;
}

export function parseProtocol(v: string | undefined): Protocol {
  const key = v?.trim().toLowerCase();
  const mapped = key ? (cliProtocolAliases[key] ?? (protocols.includes(key as Protocol) ? (key as Protocol) : null)) : null;
  if (!mapped) {
    throw new YskError("config", "--protocol 必须是 openai-chat(c) | openai-responses(r) | anthropic-messages(m)");
  }
  return mapped;
}

function formatMatterDetail(m: Matter): string {
  const safe = (s: string) => sanitizeDisplay(s);
  return [
    `提醒 #${safe(m.id)}（${categoryLabels[m.category]}｜${statusLabels[m.status]}）：${safe(m.headline)}`,
    `会话：${safe(m.sessionKey)}`,
    `涉及：${safe(m.subject)}`,
    `解释：${safe(m.explanation)}`,
    `影响：${safe(m.impact)}`,
    "证据：",
    ...m.evidence.map(e => `- [${roleLabels[e.role]}@${safe(e.locator)}] "${safe(e.quote).replace(/\s+/g, " ").trim()}"`),
  ].join("\n");
}

const timeStr = (ms: number) => new Date(ms).toTimeString().slice(0, 8);

function printReport(r: InstallReport, io: CliIO): number {
  io.print(r.lines.join("\n") + "\n");
  return r.ok ? 0 : 1;
}

export async function runCli(argv: string[], io: CliIO): Promise<number> {
  const [cmd, ...rest] = argv;
  try {
    switch (cmd) {
      case undefined:
      case "help":
      case "--help":
      case "-h":
        io.print(usage + "\n");
        return 0;

      case "config":
        return await handleConfig(rest, io);

      case "enable":
      case "disable": {
        const { values } = parseArgs({
          args: rest,
          options: {
            global: { type: "boolean" },
            client: { type: "string" },
            path: { type: "string" },
          },
        });
        const db = openState(dataDir(), { busyMs: 5_000 });
        try {
          const r = await applySwitch({
            db,
            enable: cmd === "enable",
            global: !!values.global,
            root: normalizeRoot(values.path ?? process.cwd()),
            only: values.client ? parseClient(values.client) : undefined,
          });
          return printReport(r, io);
        } finally {
          db.close();
        }
      }

      case "status":
        return handleStatus(rest, io);

      case "inbox":
        return handleInbox(rest, io);

      case "show": {
        if (!rest[0]) throw new YskError("config", "请提供提醒编号，例如 ysk show a1b2c3");
        const db = openState(dataDir());
        try {
          const row = getObservation(db, rest[0]);
          if (!row) {
            io.print(`未找到编号为 ${rest[0]} 的提醒。\n`);
            return 1;
          }
          io.print(formatMatterDetail(rowToMatter(row)) + "\n");
          return 0;
        } finally {
          db.close();
        }
      }

      case "check":
        return await handleCheck(rest, io);

      case "eval":
        return await handleEval(rest, io);

      case "install": {
        if (!rest[0]) throw new YskError("config", "需要插件包目录");
        return printReport(await installPackage(resolve(rest[0])), io);
      }

      case "uninstall": {
        if (rest.length > 0) {
          if (rest.some(arg => arg === "--client" || arg.startsWith("--client="))) {
            throw new YskError("config", "不支持单端卸载；如需停用某一端，请使用 ysk disable [--global] --client <客户端>");
          }
          throw new YskError("config", `ysk uninstall 不接受额外参数（收到：${rest.join(" ")}）；如需停用某一端请使用 ysk disable [--global] --client <客户端>`);
        }
        return printReport(await uninstallAll(), io);
      }

      default:
        io.print(`不认识的命令：${cmd}\n${usage}\n`);
        return 1;
    }
  } catch (error) {
    io.print(`${(error as Error).message}\n`);
    return 1;
  }
}

async function handleConfig(argv: string[], io: CliIO): Promise<number> {
  const [sub = "show", ...rest] = argv;
  if (sub === "show") {
    const { values } = parseArgs({ args: rest, options: { project: { type: "boolean" }, path: { type: "string" } } });
    const root = normalizeRoot(values.path ?? process.cwd());
    const cfg = resolveConfig(root);
    const lines = [
      `项目：${root}`,
      cfg.model
        ? `模型入口（来源：${cfg.modelSource === "project" ? "项目级覆盖" : "全局默认"}）：${cfg.model.protocol} | ${cfg.model.baseUrl} | ${cfg.model.model} | 密钥 ${maskSecret(cfg.model.apiKey)} | authStyle=${cfg.model.authStyle} | timeout=${cfg.model.timeoutMs}ms`
        : "模型入口：尚未配置（请运行 ysk config set）",
      `观察参数（来源：${cfg.observerSource === "project" ? "项目级" : cfg.observerSource === "global" ? "全局" : "内置默认"}）：language=${cfg.observer.language} waitMs=${cfg.observer.waitMs} confirmMode=${cfg.observer.confirmMode} maxChecksPerHour=${cfg.observer.maxChecksPerHour} minIntervalSec=${cfg.observer.minIntervalSec}`,
    ];
    io.print(lines.join("\n") + "\n");
    return 0;
  }

  if (sub === "set") {
    const { values } = parseArgs({
      args: rest,
      options: {
        project: { type: "boolean" },
        path: { type: "string" },
        protocol: { type: "string" },
        "base-url": { type: "string" },
        model: { type: "string" },
        "api-key-stdin": { type: "boolean" },
        "auth-style": { type: "string" },
        "timeout-ms": { type: "string" },
        "reasoning-effort": { type: "string" },
      },
    });
    const protocol = parseProtocol(values.protocol);
    if (!values["base-url"] || !values.model) {
      throw new YskError("config", "必须同时提供 --protocol、--base-url 与 --model");
    }
    const apiKey = (values["api-key-stdin"] ? await io.readStdin() : await io.readSecret("请输入 API 密钥（无回显）：")).trim();
    if (!apiKey) throw new YskError("config", "API 密钥不能为空");

    const input = {
      protocol,
      baseUrl: values["base-url"],
      model: values.model,
      apiKey,
      authStyle: (values["auth-style"] as AuthStyle | undefined) ?? "auto",
      ...(values["timeout-ms"] ? { timeoutMs: Number(values["timeout-ms"]) } : {}),
      ...(values["reasoning-effort"] ? { reasoningEffort: values["reasoning-effort"] as "none" | "low" | "medium" | "high" } : {}),
    };

    const saved = values.project
      ? setProjectModel(normalizeRoot(values.path ?? process.cwd()), input)
      : setGlobalModel(input);
    io.print(
      `已保存${values.project ? "项目级" : "全局"}模型配置：${saved.protocol} | ${saved.baseUrl} | ${saved.model} | 密钥 ${maskSecret(saved.apiKey)}\n`,
    );
    return 0;
  }

  if (sub === "unset") {
    const { values } = parseArgs({ args: rest, options: { project: { type: "boolean" }, path: { type: "string" } } });
    if (!values.project) throw new YskError("config", "请指定 --project 以移除项目级覆盖");
    const root = normalizeRoot(values.path ?? process.cwd());
    const removed = unsetProjectModel(root);
    io.print(removed ? `已清除项目 ${root} 的模型覆盖，回退使用全局配置。\n` : `项目 ${root} 当前没有项目级模型覆盖。\n`);
    return 0;
  }

  if (sub === "observer") {
    const { values } = parseArgs({
      args: rest,
      options: {
        project: { type: "boolean" },
        path: { type: "string" },
        language: { type: "string" },
        "wait-ms": { type: "string" },
        "confirm-mode": { type: "string" },
        "max-checks-per-hour": { type: "string" },
        "min-interval-sec": { type: "string" },
        "agy-output-mode": { type: "string" },
      },
    });
    if (values["agy-output-mode"] && values["agy-output-mode"] !== "errorMessage") {
      throw new YskError("config", "当前 Antigravity 宿主版本不支持 userMarkdown 输出模式，仅支持 errorMessage");
    }
    const patch = {
      ...(values.language ? { language: values.language } : {}),
      ...(values["wait-ms"] !== undefined ? { waitMs: Number(values["wait-ms"]) } : {}),
      ...(values["confirm-mode"] ? { confirmMode: values["confirm-mode"] as ConfirmMode } : {}),
      ...(values["max-checks-per-hour"] !== undefined ? { maxChecksPerHour: Number(values["max-checks-per-hour"]) } : {}),
      ...(values["min-interval-sec"] !== undefined ? { minIntervalSec: Number(values["min-interval-sec"]) } : {}),
      ...(values["agy-output-mode"] ? { agyOutputMode: "errorMessage" as const } : {}),
    };
    const updated = values.project
      ? setProjectObserver(normalizeRoot(values.path ?? process.cwd()), patch)
      : setGlobalObserver(patch);
    io.print(
      `已更新${values.project ? "项目级" : "全局"}观察参数：language=${updated.language} waitMs=${updated.waitMs} confirmMode=${updated.confirmMode} maxChecksPerHour=${updated.maxChecksPerHour} minIntervalSec=${updated.minIntervalSec}\n`,
    );
    return 0;
  }

  throw new YskError("config", `未知 config 子命令：${sub}`);
}

function handleStatus(argv: string[], io: CliIO): number {
  const { values } = parseArgs({ args: argv, options: { path: { type: "string" } } });
  const root = normalizeRoot(values.path ?? process.cwd());
  const cfg = resolveConfig(root);
  const inst = readInstallation();
  const db = openState(dataDir());
  try {
    const lines: string[] = [
      inst
        ? `安装：${inst.clients.join("、")}（插件源 ${inst.marketplace}）`
        : "安装：尚未安装（请在仓库中运行 bun run build && ./install.sh）",
      cfg.model
        ? `模型（${cfg.modelSource === "project" ? "项目级" : "全局"}）：${cfg.model.protocol} | ${cfg.model.baseUrl} | ${cfg.model.model} | 密钥 ${maskSecret(cfg.model.apiKey)}`
        : "模型：未配置（运行 ysk config set）",
      `观察参数：language=${cfg.observer.language} waitMs=${cfg.observer.waitMs} confirmMode=${cfg.observer.confirmMode} maxChecksPerHour=${cfg.observer.maxChecksPerHour}`,
      `项目：${root}`,
    ];

    for (const c of clients) {
      if (inst && !inst.clients.includes(c)) {
        lines.push(`  ${c}：未安装`);
        continue;
      }
      const sw = effectiveClientSwitch(db, root, c);
      let extra = "";
      if (c === "codex") {
        const d = codexDiagnostics(root);
        const notes = [
          d.hooksFeature ? "hooks=true" : "缺少 [features].hooks=true",
          d.hooksTrusted ? "钩子已信任" : "钩子待信任",
          d.projectTrusted ? "项目已信任" : "项目未信任",
        ];
        extra = `（${notes.join("，")}）`;
      }
      lines.push(`  ${c}：${sw.enabled ? "开启" : "关闭"}（来源：${sw.source}）${extra}`);
    }

    const total = countChecksSince(db, 0);
    const hour = countChecksSince(db, Date.now() - 3_600_000);
    const last = recentChecks(db, 1)[0];
    lines.push(
      `检查：共 ${total} 次，最近 1 小时 ${hour} 次${last ? `；最近一次 ${timeStr(last.started_at)} ${last.stage} ${last.outcome}${last.detail ? `：${last.detail}` : ""}` : ""}`,
    );

    const pending = listObservations(db, { statuses: ["candidate", "confirmed"], limit: 100 }).length;
    const shown = listObservations(db, { statuses: ["shown"], limit: 100 }).length;
    lines.push(`提醒：待展示 ${pending} 条，已展示 ${shown} 条`);

    for (const d of recentDiagnostics(db, 5)) {
      lines.push(`诊断：[${d.source}] ${d.message}（${timeStr(d.at)}）`);
    }
    io.print(lines.join("\n") + "\n");
    return 0;
  } finally {
    db.close();
  }
}

function handleInbox(argv: string[], io: CliIO): number {
  const { values } = parseArgs({
    args: argv,
    options: { limit: { type: "string" }, session: { type: "string" } },
  });
  const db = openState(dataDir());
  try {
    const rows = listObservations(db, {
      sessionId: values.session,
      statuses: ["confirmed", "shown"],
      limit: values.limit ? Number(values.limit) : 30,
    });
    if (!rows.length) {
      io.print("收件箱是空的。\n");
      return 0;
    }
    io.print(rows.map(r => `#${sanitizeDisplay(r.id)} [${statusLabels[r.status]}] ${sanitizeDisplay(r.headline)}`).join("\n") + "\n");
    return 0;
  } finally {
    db.close();
  }
}

async function handleCheck(argv: string[], io: CliIO): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      client: { type: "string" },
      session: { type: "string" },
      transcript: { type: "string" },
      path: { type: "string" },
    },
  });
  const client = parseClient(values.client);
  if (!values.session) throw new YskError("config", "请通过 --session 指定会话编号");
  const root = normalizeRoot(values.path ?? process.cwd());
  const db = openState(dataDir(), { busyMs: 5_000 });
  try {
    const existing = findSession(db, client, values.session, root);
    if (!existing && !values.transcript) {
      throw new YskError("config", "未找到已登记的会话，请用 --transcript 指定会话记录文件");
    }
    const manualTranscript = values.transcript ? resolve(values.transcript) : undefined;
    // 若显式指定了外部/不同的 --transcript 文件，隔离到独立 manual 会话键，绝不污染原自动会话的进度与待投递队列（结果仍可在 inbox 回看）
    const isolateManual = !!manualTranscript && existing?.transcript_path !== manualTranscript;
    const targetSessionId = isolateManual
      ? `${values.session}#manual:${createHash("sha256").update(manualTranscript).digest("hex").slice(0, 8)}`
      : values.session;
    const row = isolateManual
      ? touchSession(db, { client, root, sessionId: targetSessionId, transcriptPath: null })
      : existing!;
    registerJob(db, row.session_key);
    const res = await runWorker({
      db,
      manual: [row.session_key],
      manualTranscripts: manualTranscript ? { [row.session_key]: manualTranscript } : undefined,
    });
    io.print(
      res.reason !== "idle"
        ? `${res.detail ?? "后台正忙，请稍后重试。"}\n`
        : res.detail
          ? `${res.detail}\n`
          : `手动检查完成，处理了 ${res.processed} 个待办。\n`,
    );
    return res.reason === "idle" ? 0 : 1;
  } finally {
    db.close();
  }
}

async function handleEval(argv: string[], io: CliIO): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      dataset: { type: "string" },
      "confirm-mode": { type: "string" },
      path: { type: "string" },
    },
  });
  const root = normalizeRoot(values.path ?? process.cwd());
  const cfg = resolveConfig(root);
  if (!cfg.model) throw new YskError("config", "请先运行 ysk config set 配置观察模型");

  const datasetDir = resolve(values.dataset ?? join(process.cwd(), "eval", "fixtures"));
  if (!existsSync(datasetDir)) throw new YskError("config", `找不到样本目录：${datasetDir}`);

  const fixtures = loadEvalFixtures(datasetDir);
  const model = createProvider(cfg.model);
  const modeArg = values["confirm-mode"] ?? "both";
  const modes: ConfirmMode[] = modeArg === "both" ? ["single", "two-stage"] : [modeArg as ConfirmMode];

  for (const m of modes) {
    const summary = await runEvalMode(fixtures, model, m, { language: cfg.observer.language });
    io.print(formatEvalSummary(summary) + "\n\n");
  }
  return 0;
}

// 终端无回显密钥读取，避免密钥落入终端历史
async function readNoEcho(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) {
    return (await Bun.stdin.text()).trim();
  }
  process.stderr.write(prompt);
  return await new Promise<string>((resolvePromise, rejectPromise) => {
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    let buf = "";
    const cleanup = () => {
      stdin.removeListener("data", onData);
      stdin.setRawMode(!!wasRaw);
      stdin.pause();
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\u0003") {
          cleanup();
          process.stderr.write("\n");
          rejectPromise(new YskError("config", "已取消输入"));
          return;
        }
        if (ch === "\r" || ch === "\n") {
          cleanup();
          process.stderr.write("\n");
          resolvePromise(buf);
          return;
        }
        if (ch === "\u007f" || ch === "\b") {
          buf = buf.slice(0, -1);
        } else {
          buf += ch;
        }
      }
    };
    stdin.on("data", onData);
  });
}

export const terminalIO: CliIO = {
  print: text => process.stdout.write(text),
  readSecret: readNoEcho,
  readStdin: () => Bun.stdin.text(),
};

async function handleHookEntry(argv: string[]): Promise<string> {
  const client = argv[0] as Client;
  if (!clients.includes(client)) return "{}";
  let output: HookOutput = {};
  let agyOutputMode: "errorMessage" | "userMarkdown" = "errorMessage";
  try {
    const raw = JSON.parse((await Bun.stdin.text()) || "{}");
    const db = openState(dataDir(), { busyMs: 50 });
    try {
      const parsed = adapters[client].parseHook(raw);
      if (parsed) agyOutputMode = resolveConfig(parsed.root).observer.agyOutputMode;
      output = await runHook(client, raw, { db, wake: wakeWorker });
    } finally {
      db.close();
    }
  } catch (error) {
    // 任何本地故障必须 fail-open，绝不阻塞主代理
    try {
      const db = openState(dataDir(), { busyMs: 50 });
      try {
        addDiagnostic(db, "hook", `${(error as Error).name}：${(error as Error).message}`);
      } finally {
        db.close();
      }
    } catch {
      /* 静默降级 */
    }
    return "{}";
  }
  return adapters[client].format(output, { agyOutputMode });
}

function wakeWorker(): void {
  const args = process.execPath.endsWith("/bun") ? [Bun.main, "_worker"] : ["_worker"];
  Bun.spawn([process.execPath, ...args], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    detached: true,
  }).unref();
}

// 单二进制三种运行模式：终端命令、_hook（客户端钩子）、_worker（按需后台）
if (import.meta.main) {
  const [mode, ...rest] = process.argv.slice(2);
  if (mode === "_worker") {
    const db = openState(dataDir(), { busyMs: 5_000 });
    try {
      await runWorker({ db });
    } finally {
      db.close();
    }
  } else if (mode === "_hook") {
    process.stdout.write(await handleHookEntry(rest));
  } else {
    process.exit(await runCli(process.argv.slice(2), terminalIO));
  }
}
