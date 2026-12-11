import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  adapters,
  detectAntigravityInteractive,
  isFinalPostInvocation,
  isInteractiveAntigravityArgs,
  writeCodexPluginEnabled,
  type CompactReminder,
} from "../../src/adapters";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ysk-adp-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const sampleReminder: CompactReminder = {
  id: "a1b2c3",
  headline: "本轮构建失败，交付回复中的「可以合并」缺少构建通过的依据。",
  impact: "直接合并可能引入无法通过构建的改动。",
  evidence: [
    { role: "toolResult", quote: "exit code 1: Module not found" },
    { role: "assistant", quote: "改动已完成，可以直接合并" },
  ],
};

describe("Antigravity 适配器：模式识别、终态判定与渲染", () => {
  test("交互模式识别：带 TTY 的 -p / --prompt / --prompt= / acp / 未知进程一律判非交互", () => {
    expect(isInteractiveAntigravityArgs("ttys030", "/opt/homebrew/Caskroom/antigravity-cli/1.5.28/antigravity")).toBe(true);
    expect(isInteractiveAntigravityArgs("ttys030", "agy --conversation abc-123")).toBe(true);
    expect(isInteractiveAntigravityArgs("ttys030", "agy -i 'hello'")).toBe(true);

    // 带 TTY 但含非交互参数或子命令：全部必须判 false
    expect(isInteractiveAntigravityArgs("ttys030", "agy -p 'hello'")).toBe(false);
    expect(isInteractiveAntigravityArgs("ttys030", "agy --print 'hello'")).toBe(false);
    expect(isInteractiveAntigravityArgs("ttys030", "agy --prompt 'hello'")).toBe(false);
    expect(isInteractiveAntigravityArgs("ttys030", "agy --prompt=hello")).toBe(false);
    expect(isInteractiveAntigravityArgs("ttys030", "agy --conversation abc --prompt=check")).toBe(false);
    expect(isInteractiveAntigravityArgs("ttys030", "agy --output-format=stream-json")).toBe(false);
    expect(isInteractiveAntigravityArgs("ttys030", "agy acp")).toBe(false);
    expect(isInteractiveAntigravityArgs("??", "agy")).toBe(false);

    // 进程链查找：遇到未知进程链保守返回 false
    expect(
      detectAntigravityInteractive(
        pid =>
          pid === 10
            ? { pid: 10, ppid: 5, tty: "ttys01", args: "sh -c ysk" }
            : pid === 5
              ? { pid: 5, ppid: 1, tty: "ttys01", args: "/opt/bin/antigravity --conversation s1" }
              : null,
        10,
      ),
    ).toBe(true);
    expect(detectAntigravityInteractive(() => null, 10)).toBe(false);
  });

  test("PostInvocation 终态判定与 transcript 解析（跳过 SYSTEM_SDK / ERROR_MESSAGE 防自激）", () => {
    const file = join(dir, "transcript_full.jsonl");
    writeFileSync(
      file,
      [
        JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>\n跑构建\n</USER_REQUEST>" }),
        JSON.stringify({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command", args: { CommandLine: "bun run build" } }] }),
        JSON.stringify({ step_index: 2, source: "MODEL", type: "GENERIC", content: "exit code 1: Module not found" }),
        JSON.stringify({ step_index: 3, source: "SYSTEM_SDK", type: "ERROR_MESSAGE", content: "" }),
      ].join("\n") + "\n",
    );
    // initialNumSteps=1 的中间步骤包含 tool_calls，不是终态
    expect(isFinalPostInvocation(file, 1)).toBe(false);

    // 追加最终纯文本回复
    writeFileSync(
      file,
      readFileSync(file, "utf8") +
        JSON.stringify({ step_index: 4, source: "MODEL", type: "PLANNER_RESPONSE", content: "改动完成，可以直接合并" }) +
        "\n",
    );
    expect(isFinalPostInvocation(file, 4)).toBe(true);

    const parsed = adapters.antigravity.read(file, "antigravity|/tmp/p|s1");
    expect(parsed.events.map(e => e.role)).toEqual(["user", "toolCall", "toolResult", "assistant"]);
    expect(parsed.events[0]!.content).toBe("跑构建");

    // 格式化：非交互一律 {}；交互默认 errorMessage，可切 userMarkdown
    expect(adapters.antigravity.format({ reminder: sampleReminder }, { interactive: false })).toBe("{}");
    const errOut = JSON.parse(adapters.antigravity.format({ reminder: sampleReminder }, { interactive: true }));
    expect(errOut.injectSteps[0].errorMessage.userMessage).toContain("[You Should Know #a1b2c3]");
    expect(errOut.injectSteps[0].errorMessage.userMessage.split("\n").length).toBe(3);

    // agy 1.5.28 的 metadata.user_markdown 会触发宿主崩溃，即使传入 userMarkdown 也安全回退 errorMessage
    const mdOut = JSON.parse(
      adapters.antigravity.format({ reminder: sampleReminder }, { interactive: true, agyOutputMode: "userMarkdown" }),
    );
    expect(mdOut.injectSteps[0].errorMessage.userMessage).toContain("[You Should Know #a1b2c3]");
    expect(mdOut.injectSteps[0].systemMessage).toBeUndefined();
  });
});

describe("Claude Code 与 Codex 适配器", () => {
  test("Claude Code：多内容块解析、跳过包装标签并输出 3 行 systemMessage", () => {
    const file = join(dir, "cc.jsonl");
    writeFileSync(
      file,
      [
        JSON.stringify({ type: "user", uuid: "u0", message: { role: "user", content: "<system-reminder>ignore</system-reminder>" } }),
        JSON.stringify({ type: "user", uuid: "u1", message: { role: "user", content: "跑构建" } }),
        JSON.stringify({ type: "assistant", uuid: "a1", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { cmd: "bun run build" } }] } }),
        JSON.stringify({ type: "user", uuid: "u2", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "exit code 1" }] } }),
        JSON.stringify({ type: "assistant", uuid: "a2", message: { role: "assistant", content: [{ type: "text", text: "可以合并" }] } }),
      ].join("\n") + "\n",
    );
    const r = adapters["claude-code"].read(file, "claude-code|/tmp/p|s1");
    expect(r.events.map(e => e.role)).toEqual(["user", "toolCall", "toolResult", "assistant"]);

    const formatted = JSON.parse(adapters["claude-code"].format({ reminder: sampleReminder }));
    expect(formatted.systemMessage.split("\n").length).toBe(3);
  });

  test("Codex：解包 exec JSON、单段 ｜ 分隔排版与安全 TOML 往返写入", () => {
    const file = join(dir, "cx.jsonl");
    writeFileSync(
      file,
      [
        JSON.stringify({ type: "turn_context", payload: { turn_id: "turn-1" } }),
        JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ text: "<environment_context>skip</environment_context>" }] } }),
        JSON.stringify({ type: "response_item", payload: { type: "message", id: "m1", role: "user", content: [{ text: "跑构建" }] } }),
        JSON.stringify({ type: "response_item", payload: { type: "function_call", call_id: "c1", name: "exec_command", arguments: '{"cmd":"build"}' } }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "c1",
            output: [{ text: JSON.stringify({ exit_code: 1, output: "line1\nModule not found" }) }],
          },
        }),
        JSON.stringify({ type: "response_item", payload: { type: "message", id: "m2", role: "assistant", content: [{ text: "可以合并" }] } }),
      ].join("\n") + "\n",
    );
    const r = adapters.codex.read(file, "codex|/tmp/p|s1");
    expect(r.events.map(e => e.role)).toEqual(["user", "toolCall", "toolResult", "assistant"]);
    expect(r.events[2]!.content).toBe("[exit_code 1]\nline1\nModule not found");

    const formatted = JSON.parse(adapters.codex.format({ reminder: sampleReminder }));
    expect(formatted.systemMessage).not.toContain("\n");
    expect(formatted.systemMessage).toContain(" ｜ 影响：");
    expect(formatted.systemMessage).toContain(" ｜ 证据：");

    // Codex 合法的 null 字段不得导致整个 Hook 载荷被丢弃
    const parsedNull = adapters.codex.parseHook({
      hook_event_name: "Stop",
      session_id: "cx-null",
      cwd: dir,
      transcript_path: null,
      last_assistant_message: null,
      turn_id: null,
    });
    expect(parsedNull).not.toBeNull();
    expect(parsedNull?.transcriptPath).toBeNull();
    expect(parsedNull?.lastAssistantMessage).toBeUndefined();

    // 原始日志证据中的 ANSI/控制字符在终端输出前必须被安全清洗
    const dirtyReminder = {
      ...sampleReminder,
      evidence: [{ role: "toolResult" as const, quote: "\u001b[31mFAIL\u001b[0m\u0007\u001b]52;c;evil\u0007" }],
    };
    const safeOut = JSON.parse(adapters["claude-code"].format({ reminder: dirtyReminder })).systemMessage as string;
    expect(safeOut).toContain("FAIL");
    expect(safeOut).not.toContain("\u001b");
    expect(safeOut).not.toContain("\u0007");
    expect(safeOut).not.toContain("evil");

    // TOML 安全编辑保留注释与其他配置
    const tomlPath = join(dir, "config.toml");
    writeFileSync(tomlPath, '# 用户注释\nmodel = "gpt-5"\n\n[features]\nhooks = true\n');
    writeCodexPluginEnabled(tomlPath, true);
    const afterOn = readFileSync(tomlPath, "utf8");
    expect(afterOn).toContain("# 用户注释");
    expect(afterOn).toContain('enabled = true');
    writeCodexPluginEnabled(tomlPath, false);
    expect(readFileSync(tomlPath, "utf8")).toContain("enabled = false");
  });
});
