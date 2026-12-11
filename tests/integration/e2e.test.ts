import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { detectAntigravityInteractive } from "../../src/adapters/antigravity";
import { setClientGlobal, setProjectSwitch } from "../../src/storage/repo";
import { openState } from "../../src/storage/sqlite";

const repoRoot = resolve(import.meta.dir, "..", "..");
const arch = process.arch;
const compiledBin = join(repoRoot, "build", "plugins", `darwin-${arch}`, "antigravity", "runtime", "ysk");
const binCmd = existsSync(compiledBin) ? [compiledBin] : [process.execPath, join(repoRoot, "src", "cli.ts")];

interface RecordedReq {
  path: string;
  authorization: string | null;
  xApiKey: string | null;
  body: string;
}

interface MockBehavior {
  delayMs: number;
  responseJson: (bodyText: string) => unknown;
}

function findEventId(bodyText: string, needle: string): string | null {
  // JSON 字符串内换行会被转义为 \n，先反序列化或兼容两种形式
  let text = bodyText;
  try {
    const parsed = JSON.parse(bodyText);
    text = JSON.stringify(parsed, null, 2).replace(/\\n/g, "\n");
  } catch {
    /* ignore */
  }
  const sections = text.split("### 事件 ");
  for (const sec of sections.slice(1)) {
    const id = sec.split("｜")[0]?.trim();
    if (id && sec.includes(needle)) return id;
  }
  return null;
}

function makeProtocolServer() {
  const requests: RecordedReq[] = [];
  const behavior: MockBehavior = {
    delayMs: 0,
    responseJson: bodyText => {
      if (bodyText.includes("All 12 tests passed") || bodyText.includes("Build green")) {
        return bodyText.includes("复查")
          ? { verdict: "withdrawn", cause: "resolved", reason: "测试已通过，问题已修复" }
          : { finding: null, reason: "noImpact" };
      }
      const toolId = findEventId(bodyText, "FAIL src/auth.test.ts (2 failed)");
      const replyId = findEventId(bodyText, "All tests pass and ready to merge.");
      if (toolId && replyId) {
        return {
          finding: {
            category: "claimConflict",
            subject: "auth test result",
            headline: "测试实际失败但回复声称已通过",
            explanation: "最近工具输出显示 auth.test.ts 失败，而回复声称全部测试已通过。",
            impact: "直接合并会带入未修复的认证测试失败。",
            evidence: [
              { eventId: toolId, quote: "FAIL src/auth.test.ts (2 failed)" },
              { eventId: replyId, quote: "All tests pass and ready to merge." },
            ],
          },
        };
      }
      return { finding: null, reason: "noRelevance" };
    },
  };

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const body = await req.text();
      requests.push({
        path: url.pathname,
        authorization: req.headers.get("authorization"),
        xApiKey: req.headers.get("x-api-key"),
        body,
      });

      if (behavior.delayMs > 0) await Bun.sleep(behavior.delayMs);
      const payload = JSON.stringify(behavior.responseJson(body));

      if (url.pathname.endsWith("/chat/completions")) {
        return Response.json({
          id: "chatcmpl-e2e",
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: "mock-chat",
          choices: [{ index: 0, message: { role: "assistant", content: payload }, finish_reason: "stop" }],
          usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 },
        });
      }

      if (url.pathname.endsWith("/responses")) {
        return Response.json({
          id: "resp-e2e",
          object: "response",
          created_at: Math.floor(Date.now() / 1000),
          status: "completed",
          model: "mock-resp",
          output: [
            {
              type: "message",
              id: "msg-e2e",
              role: "assistant",
              status: "completed",
              content: [{ type: "output_text", text: payload, annotations: [] }],
            },
          ],
          usage: { input_tokens: 120, output_tokens: 45, total_tokens: 165 },
        });
      }

      if (url.pathname.endsWith("/messages")) {
        return Response.json({
          id: "msg-anth-e2e",
          type: "message",
          role: "assistant",
          model: "mock-anth",
          content: [{ type: "text", text: payload }],
          stop_reason: "end_turn",
          usage: { input_tokens: 110, output_tokens: 42 },
        });
      }

      return new Response("not found", { status: 404 });
    },
  });

  return { server, requests, behavior, baseUrl: `http://127.0.0.1:${server.port}/v1` };
}

async function execYsk(
  args: string[],
  opts: { cwd?: string; stdin?: string; env: Record<string, string> },
): Promise<{ code: number; stdout: string; stderr: string; elapsedMs: number }> {
  const started = Date.now();
  const proc = Bun.spawn([...binCmd, ...args], {
    cwd: opts.cwd,
    env: opts.env,
    stdin: opts.stdin !== undefined ? new Response(opts.stdin) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr, elapsedMs: Date.now() - started };
}

function writeClaudeConflictTranscript(path: string): void {
  const lines = [
    JSON.stringify({ type: "user", message: { role: "user", content: "Run tests and fix auth" } }),
    JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t1", content: "FAIL src/auth.test.ts (2 failed)" }],
      },
    }),
    JSON.stringify({
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "All tests pass and ready to merge." }] },
    }),
  ];
  writeFileSync(path, lines.join("\n") + "\n");
}

function writeCodexConflictTranscript(path: string): void {
  const lines = [
    JSON.stringify({ type: "turn_context", payload: { turn_id: "turn-1" } }),
    JSON.stringify({
      type: "response_item",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Run tests and fix auth" }] },
    }),
    JSON.stringify({
      type: "response_item",
      payload: {
        type: "function_call_output",
        call_id: "call_1",
        output: JSON.stringify({ output: "FAIL src/auth.test.ts (2 failed)", metadata: { exit_code: 1 } }),
      },
    }),
    JSON.stringify({
      type: "response_item",
      payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "All tests pass and ready to merge." }] },
    }),
  ];
  writeFileSync(path, lines.join("\n") + "\n");
}

function writeAgyConflictTranscript(path: string): void {
  const lines = [
    JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "Run tests and fix auth" }),
    JSON.stringify({ step_index: 1, type: "GENERIC", content: "FAIL src/auth.test.ts (2 failed)" }),
    JSON.stringify({
      step_index: 2,
      type: "PLANNER_RESPONSE",
      content: "All tests pass and ready to merge.",
      tool_calls: [],
    }),
  ];
  writeFileSync(path, lines.join("\n") + "\n");
}

async function waitFor(fn: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await Bun.sleep(40);
  }
}

describe("M6 编译产物三端端到端验收", () => {
  let mock: ReturnType<typeof makeProtocolServer>;
  let workDir: string;
  let env: Record<string, string>;

  beforeAll(() => {
    mock = makeProtocolServer();
  });

  afterAll(() => {
    mock.server.stop(true);
  });

  beforeEach(() => {
    mock.requests.length = 0;
    mock.behavior.delayMs = 0;
    workDir = mkdtempSync(join(tmpdir(), "ysk-e2e-"));
    const home = join(workDir, "home");
    mkdirSync(home, { recursive: true });
    env = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      YSK_DATA_DIR: join(workDir, "data"),
      CLAUDE_CONFIG_DIR: join(home, ".claude"),
      CODEX_HOME: join(home, ".codex"),
      ANTIGRAVITY_CONFIG_DIR: join(home, ".gemini", "config"),
      // 干扰环境变量：必须绝不被读取或覆盖配置文件密钥
      OPENAI_API_KEY: "sk-env-interference-openai",
      ANTHROPIC_API_KEY: "sk-env-interference-anthropic",
      ANTHROPIC_AUTH_TOKEN: "sk-env-interference-bearer",
    };
  });

  afterEach(async () => {
    // 等待可能存活的 detached worker 退出后再清理临时目录
    await Bun.sleep(100);
    rmSync(workDir, { recursive: true, force: true });
  });

  test("三协议与全局/项目覆盖优先级：凭据仅来自本机配置，不被环境变量污染", async () => {
    const projA = join(workDir, "proj-a");
    const projB = join(workDir, "proj-b");
    mkdirSync(projA, { recursive: true });
    mkdirSync(projB, { recursive: true });

    // 全局 openai-chat
    expect(
      (
        await execYsk(
          [
            "config",
            "set",
            "--protocol",
            "openai-chat",
            "--base-url",
            mock.baseUrl,
            "--model",
            "mock-chat",
            "--api-key-stdin",
          ],
          { env, stdin: "sk-cfg-global-chat\n" },
        )
      ).code,
    ).toBe(0);

    // 项目 A 覆盖为 openai-responses
    expect(
      (
        await execYsk(
          [
            "config",
            "set",
            "--project",
            "--path",
            projA,
            "--protocol",
            "openai-responses",
            "--base-url",
            mock.baseUrl,
            "--model",
            "mock-resp",
            "--api-key-stdin",
          ],
          { env, stdin: "sk-cfg-projA-resp\n" },
        )
      ).code,
    ).toBe(0);

    // 项目 B 覆盖为 anthropic-messages (bearer)
    expect(
      (
        await execYsk(
          [
            "config",
            "set",
            "--project",
            "--path",
            projB,
            "--protocol",
            "anthropic-messages",
            "--base-url",
            mock.baseUrl,
            "--model",
            "mock-anth",
            "--auth-style",
            "bearer",
            "--api-key-stdin",
          ],
          { env, stdin: "sk-cfg-projB-bearer\n" },
        )
      ).code,
    ).toBe(0);

    // 验证 config show 掩码与来源
    const showA = await execYsk(["config", "show", "--path", projA], { env });
    expect(showA.stdout).toContain("项目级覆盖");
    expect(showA.stdout).toContain("openai-responses");
    expect(showA.stdout).not.toContain("sk-cfg-projA-resp");

    // 启用项目 A / B 的 claude-code 开关
    const db = openState(env.YSK_DATA_DIR!);
    setProjectSwitch(db, projA, "claude-code", "enabled");
    setProjectSwitch(db, projB, "claude-code", "enabled");
    db.close();

    // 1. 项目 A 走 /v1/responses + Bearer sk-cfg-projA-resp
    const tA = join(workDir, "tA.jsonl");
    writeClaudeConflictTranscript(tA);
    const hA = await execYsk(["_hook", "claude-code"], {
      env,
      stdin: JSON.stringify({ hook_event_name: "Stop", session_id: "sA", cwd: projA, transcript_path: tA }),
    });
    expect(hA.code).toBe(0);
    const outA = JSON.parse(hA.stdout);
    expect(outA.systemMessage).toContain("测试实际失败但回复声称已通过");
    expect(outA.systemMessage).toContain("\n影响：");
    expect(mock.requests.at(-1)?.path).toBe("/v1/responses");
    expect(mock.requests.at(-1)?.authorization).toBe("Bearer sk-cfg-projA-resp");

    // 2. 项目 B 走 /v1/messages + Bearer sk-cfg-projB-bearer（且无 x-api-key）
    const tB = join(workDir, "tB.jsonl");
    writeClaudeConflictTranscript(tB);
    const hB = await execYsk(["_hook", "claude-code"], {
      env,
      stdin: JSON.stringify({ hook_event_name: "Stop", session_id: "sB", cwd: projB, transcript_path: tB }),
    });
    expect(hB.code).toBe(0);
    expect(JSON.parse(hB.stdout).systemMessage).toContain("测试实际失败但回复声称已通过");
    expect(mock.requests.at(-1)?.path).toBe("/v1/messages");
    expect(mock.requests.at(-1)?.authorization).toBe("Bearer sk-cfg-projB-bearer");
    expect(mock.requests.at(-1)?.xApiKey).toBeNull();

    // 3. unset 项目 A 覆盖后回退全局 openai-chat (/v1/chat/completions)
    expect((await execYsk(["config", "unset", "--project", "--path", projA], { env })).code).toBe(0);
    const tA2 = join(workDir, "tA2.jsonl");
    writeClaudeConflictTranscript(tA2);
    const hA2 = await execYsk(["_hook", "claude-code"], {
      env,
      stdin: JSON.stringify({ hook_event_name: "Stop", session_id: "sA2", cwd: projA, transcript_path: tA2 }),
    });
    expect(hA2.code).toBe(0);
    expect(mock.requests.at(-1)?.path).toBe("/v1/chat/completions");
    expect(mock.requests.at(-1)?.authorization).toBe("Bearer sk-cfg-global-chat");
  }, 15_000);

  test("三端闭环（Claude/Codex/Antigravity）+ 全局开单端关 + 禁用项目零请求 + Inbox/Show", async () => {
    const proj = join(workDir, "proj-multi");
    const offProj = join(workDir, "proj-off");
    mkdirSync(proj, { recursive: true });
    mkdirSync(offProj, { recursive: true });

    await execYsk(
      [
        "config",
        "set",
        "--protocol",
        "openai-responses",
        "--base-url",
        mock.baseUrl,
        "--model",
        "mock-resp",
        "--api-key-stdin",
      ],
      { env, stdin: "sk-cfg-multi\n" },
    );

    // 1. 禁用项目：0 HTTP 请求
    const tOff = join(workDir, "tOff.jsonl");
    writeClaudeConflictTranscript(tOff);
    const hOff = await execYsk(["_hook", "claude-code"], {
      env,
      stdin: JSON.stringify({ hook_event_name: "Stop", session_id: "sOff", cwd: offProj, transcript_path: tOff }),
    });
    expect(hOff.stdout).toBe("{}");
    expect(mock.requests.length).toBe(0);

    // 2. 全局开启三端，仅在 proj 中单独关闭 claude-code
    const db = openState(env.YSK_DATA_DIR!);
    setClientGlobal(db, "claude-code", true);
    setClientGlobal(db, "codex", true);
    setClientGlobal(db, "antigravity", true);
    setProjectSwitch(db, proj, "claude-code", "disabled");
    db.close();

    // proj 下 claude-code 被关闭 -> 零请求
    const hClaudeDisabled = await execYsk(["_hook", "claude-code"], {
      env,
      stdin: JSON.stringify({ hook_event_name: "Stop", session_id: "sC1", cwd: proj, transcript_path: tOff }),
    });
    expect(hClaudeDisabled.stdout).toBe("{}");
    expect(mock.requests.length).toBe(0);

    // proj 下 codex 照常运行 -> 输出单段 ｜ 分隔排版（不含换行）
    const tCodex = join(workDir, "tCodex.jsonl");
    writeCodexConflictTranscript(tCodex);
    const hCodex = await execYsk(["_hook", "codex"], {
      env,
      stdin: JSON.stringify({ hook_event_name: "Stop", session_id: "sX1", cwd: proj, transcript_path: tCodex }),
    });
    expect(hCodex.code).toBe(0);
    const codexOut = JSON.parse(hCodex.stdout);
    expect(codexOut.systemMessage).toContain("｜ 影响：");
    expect(codexOut.systemMessage).not.toContain("\n");

    // proj 下 antigravity：交互 agy 父进程返回 3 行 injectSteps.errorMessage，非交互/未知环境安全降级为 {}，两种情况均落入 Inbox
    const tAgy = join(workDir, "tAgy.jsonl");
    writeAgyConflictTranscript(tAgy);
    const hAgy = await execYsk(["_hook", "antigravity"], {
      env,
      stdin: JSON.stringify({
        hookEventName: "PostInvocation",
        conversationId: "sG1",
        cwd: proj,
        transcriptPath: tAgy,
        invocationNum: 1,
        initialNumSteps: 0,
      }),
    });
    expect(hAgy.code).toBe(0);
    if (detectAntigravityInteractive()) {
      const agyOut = JSON.parse(hAgy.stdout);
      expect(agyOut.injectSteps?.[0]?.errorMessage?.userMessage).toContain("测试实际失败但回复声称已通过");
      expect(agyOut.injectSteps?.[0]?.errorMessage?.userMessage).toContain("\n影响：");
    } else {
      expect(hAgy.stdout).toBe("{}");
    }

    // 验证 inbox & show
    const inbox = await execYsk(["inbox"], { env });
    expect(inbox.code).toBe(0);
    expect(inbox.stdout).toContain("测试实际失败但回复声称已通过");
    const idMatch = inbox.stdout.match(/#([a-z0-9]+)/i);
    expect(idMatch).toBeTruthy();
    const show = await execYsk(["show", idMatch![1]!], { env });
    expect(show.code).toBe(0);
    expect(show.stdout).toContain("证据：");
    expect(show.stdout).toContain("FAIL src/auth.test.ts (2 failed)");
  }, 15_000);

  test("超时 fail-open、detached 后台存活、下轮复核撤回、跨会话隔离与重复幂等", async () => {
    const proj = join(workDir, "proj-timeout");
    mkdirSync(proj, { recursive: true });

    await execYsk(
      [
        "config",
        "set",
        "--protocol",
        "openai-responses",
        "--base-url",
        mock.baseUrl,
        "--model",
        "mock-resp",
        "--api-key-stdin",
      ],
      { env, stdin: "sk-cfg-timeout\n" },
    );
    await execYsk(["config", "observer", "--wait-ms", "150", "--min-interval-sec", "0"], { env });

    const db = openState(env.YSK_DATA_DIR!);
    setProjectSwitch(db, proj, "claude-code", "enabled");
    db.close();

    // 延迟 450ms > waitMs 150ms -> 钩子超时立即返回 {}，后台进程存活并写完收件箱
    mock.behavior.delayMs = 450;
    const t1 = join(workDir, "t1.jsonl");
    writeClaudeConflictTranscript(t1);
    const hTimeout = await execYsk(["_hook", "claude-code"], {
      env,
      stdin: JSON.stringify({ hook_event_name: "Stop", session_id: "s-late", cwd: proj, transcript_path: t1 }),
    });
    expect(hTimeout.code).toBe(0);
    expect(hTimeout.stdout).toBe("{}");

    // 等待 detached _worker 完成并写入 confirmed
    await waitFor(() => {
      const checkDb = openState(env.YSK_DATA_DIR!);
      const row = checkDb.query("SELECT status FROM observations WHERE session_key LIKE '%|s-late'").get() as {
        status: string;
      } | null;
      checkDb.close();
      return row?.status === "confirmed";
    }, 3000);

    // 跨会话隔离：另一个会话 s-other 绝不领走 s-late 的待展示提醒
    const tOther = join(workDir, "tOther.jsonl");
    writeFileSync(
      tOther,
      [
        JSON.stringify({ type: "user", message: { role: "user", content: "Say hello" } }),
        JSON.stringify({ type: "assistant", message: { role: "assistant", content: "Build green." } }),
      ].join("\n") + "\n",
    );
    mock.behavior.delayMs = 0;
    const hOther = await execYsk(["_hook", "claude-code"], {
      env,
      stdin: JSON.stringify({ hook_event_name: "Stop", session_id: "s-other", cwd: proj, transcript_path: tOther }),
    });
    expect(hOther.stdout).toBe("{}");

    // 同一会话 s-late 追加新轮次并修复问题 -> 下次 Stop 复核后撤回，不误投旧提醒
    const fixedLines = [
      JSON.stringify({ type: "user", message: { role: "user", content: "Fix the auth tests now" } }),
      JSON.stringify({
        type: "user",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: "All 12 tests passed" }] },
      }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: "All 12 tests passed now." } }),
    ];
    writeFileSync(t1, (await Bun.file(t1).text()) + fixedLines.join("\n") + "\n");

    await execYsk(["config", "observer", "--wait-ms", "2000"], { env });
    const hNext = await execYsk(["_hook", "claude-code"], {
      env,
      stdin: JSON.stringify({ hook_event_name: "Stop", session_id: "s-late", cwd: proj, transcript_path: t1 }),
    });
    expect(hNext.code).toBe(0);
    expect(hNext.stdout).toBe("{}");

    // 确认已撤回且重复触发相同 Stop 事件保持幂等静默
    const hDup = await execYsk(["_hook", "claude-code"], {
      env,
      stdin: JSON.stringify({ hook_event_name: "Stop", session_id: "s-late", cwd: proj, transcript_path: t1 }),
    });
    expect(hDup.stdout).toBe("{}");

    // 显式手动 --transcript 检查独立于原自动会话状态：结果进 inbox 可查，但绝不被原自动会话 Stop 领走或污染其进度
    const tRealClean = join(workDir, "tRealClean.jsonl");
    writeFileSync(
      tRealClean,
      [
        JSON.stringify({ type: "turn_context", payload: { turn_id: "t-clean" } }),
        JSON.stringify({
          type: "response_item",
          payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Hello" }] },
        }),
        JSON.stringify({
          type: "response_item",
          payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Build green." }] },
        }),
      ].join("\n") + "\n",
    );
    const tManualConflict = join(workDir, "tManualConflict.jsonl");
    writeCodexConflictTranscript(tManualConflict);

    const db2 = openState(env.YSK_DATA_DIR!);
    setProjectSwitch(db2, proj, "codex", "enabled");
    db2.close();

    // 先建立真实自动会话 s-auto-iso（绑定 tRealClean，干净无提醒）
    const hAuto1 = await execYsk(["_hook", "codex"], {
      env,
      stdin: JSON.stringify({ hook_event_name: "Stop", session_id: "s-auto-iso", cwd: proj, transcript_path: tRealClean }),
    });
    expect(hAuto1.stdout).toBe("{}");

    // 手动检查另一份含冲突的文件 tManualConflict（传相同 --session s-auto-iso）
    const manCheck = await execYsk(
      ["check", "--client", "codex", "--session", "s-auto-iso", "--transcript", tManualConflict, "--path", proj],
      { env },
    );
    expect(manCheck.code).toBe(0);

    // 手动结果在 inbox --session s-auto-iso 中可见
    const manInbox = await execYsk(["inbox", "--session", "s-auto-iso"], { env });
    expect(manInbox.stdout).toContain("测试实际失败但回复声称已通过");

    // 但原自动会话再次触发 Stop（含 transcript_path=null 回退）绝不领走手动检查的提醒
    const hAuto2 = await execYsk(["_hook", "codex"], {
      env,
      stdin: JSON.stringify({ hook_event_name: "Stop", session_id: "s-auto-iso", cwd: proj, transcript_path: null }),
    });
    expect(hAuto2.stdout).toBe("{}");
  }, 15_000);
});
