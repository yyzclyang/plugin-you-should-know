import { expect, mock, test } from "claude-code/testing";
import {
  parseObservationResponse,
  normalizeTopic,
  containsSensitiveContent,
  stripControlChars,
} from "../hooks/register";

interface VirtualFs {
  files: Map<string, string>;
  symlinks: Set<string>;
  gitMap: Map<string, { commonDir: string; name: string }>;
}

function createVirtualEnv(): VirtualFs {
  const gitMap = new Map<string, { commonDir: string; name: string }>();
  gitMap.set("/repos/a", { commonDir: "/repos/a/.git", name: "a" });
  gitMap.set("/repos/a/sub", { commonDir: "/repos/a/.git", name: "a" });
  gitMap.set("/repos/a-wt", { commonDir: "/repos/a/.git", name: "a" });
  gitMap.set("/repos/a-link", { commonDir: "/repos/a/.git", name: "a" });
  gitMap.set("/repos/b", { commonDir: "/repos/b/.git", name: "b" });
  return { files: new Map(), symlinks: new Set(), gitMap };
}

function wireVirtualHost(on: any, vfs: VirtualFs, sessionId = "sess-1") {
  mock.env(on, { HOME: "/home/tester", YSK_DATA_DIR: "/data/ysk" });
  on("session.start", (_$: any, e: any) => ({ cwd: e.cwd }));
  on("classic.SessionStart", () => ({}));
  on("command.register", () => ({ value: undefined }));
  on("turn.complete", () => ({ text: "" }));
  on("session.id", () => ({ value: sessionId }));
  on("ui.toast", () => ({ value: undefined }));
  on("ui.copy", () => ({ value: { isCopied: true } }));

  on("process.run", (_$: any, e: any) => {
    const argv: string[] = e.argv ?? [];
    if (argv[0] === "/bin/sh" && argv[1] === "-c") {
      const script = argv[2] ?? "";
      // argv[3] is "--", args start at argv[4]
      const a1 = argv[4] ?? "";
      const a2 = argv[5] ?? "";
      const a3 = argv[6] ?? "";

      if (script.includes("--git-common-dir")) {
        const info = vfs.gitMap.get(a1);
        if (!info) return { value: { exitCode: 2, stdout: "", stderr: "not a git repo" } };
        return { value: { exitCode: 0, stdout: `${info.commonDir}\n${info.name}\n`, stderr: "" } };
      }
      if (script.includes("ERR:LOCK_TIMEOUT")) {
        if (vfs.symlinks.has(a1)) return { value: { exitCode: 3, stdout: "", stderr: "ERR:SYMLINK_ROOT" } };
        return { value: { exitCode: 0, stdout: "", stderr: "" } };
      }
      if (script.includes('rm -rf "$1/.lock"')) {
        return { value: { exitCode: 0, stdout: "", stderr: "" } };
      }
      if (script.includes('cat "$target"')) {
        if (vfs.symlinks.has(a1) || vfs.symlinks.has(a2)) {
          return { value: { exitCode: 3, stdout: "", stderr: "ERR:SYMLINK_TARGET" } };
        }
        if (!vfs.files.has(a2)) return { value: { exitCode: 4, stdout: "", stderr: "" } };
        return { value: { exitCode: 0, stdout: vfs.files.get(a2)!, stderr: "" } };
      }
      if (script.includes('mv -f "$tmp" "$target"')) {
        if (vfs.symlinks.has(a1) || vfs.symlinks.has(a2)) {
          return { value: { exitCode: 3, stdout: "", stderr: "ERR:SYMLINK_TARGET" } };
        }
        vfs.files.set(a2, a3);
        return { value: { exitCode: 0, stdout: "", stderr: "" } };
      }
    }
    return { value: { exitCode: 1, stdout: "", stderr: "unknown cmd" } };
  });
}

test("unit: parseObservationResponse validates reminder and memory independently", () => {
  expect(containsSensitiveContent("sk-ant-1234567890abcdefghij")).toBe(true);
  expect(stripControlChars("\x1b[31mHello\x1b[0m\tWorld")).toBe("Hello World");
  expect(normalizeTopic("Git Worktree，共享对象！")).toBe(normalizeTopic("git worktree 共享对象"));

  expect(parseObservationResponse("not json").ok).toBe(false);

  const r1 = parseObservationResponse('{"show":false,"memory":{"text":"允许 3 秒延迟","replace":2}}');
  expect(r1.ok).toBe(true);
  if (r1.ok) {
    expect(r1.data.reminder).toBe(null);
    expect(r1.data.memory).toEqual({ text: "允许 3 秒延迟", replace: 2 });
  }

  const r2 = parseObservationResponse(
    '{"show":true,"tag":"alert","topic":"t","title":"hi","body":"b","detail":"","memory":{"text":"仅保留这条便签"}}'
  );
  expect(r2.ok).toBe(true);
  if (r2.ok) {
    expect(r2.data.reminder).toBe(null);
    expect(r2.data.memory?.text).toBe("仅保留这条便签");
  }

  const r3 = parseObservationResponse(
    '{"show":true,"tag":"alert","topic":"token","title":"key","body":"sk-1234567890abcdefghijklmnop","detail":"d","memory":{"text":"正常项目决定"}}'
  );
  expect(r3.ok).toBe(true);
  if (r3.ok) {
    expect(r3.data.reminder).toBe(null);
    expect(r3.data.memory?.text).toBe("正常项目决定");
  }

  const r4 = parseObservationResponse(
    JSON.stringify({
      show: true,
      tag: "knowledge",
      topic: "Git 工作树共享对象数据库",
      scope: "global",
      title: "工作树共享对象库",
      body: "无需重复克隆",
      detail: "多个工作树共享 .git/objects。",
      memory: { text: "a".repeat(101) },
    })
  );
  expect(r4.ok).toBe(true);
  if (r4.ok) {
    expect(r4.data.reminder?.scope).toBe("global");
    expect(r4.data.memory).toBe(null);
  }
});

test("project toggle shares state across worktrees, isolates clones and clients, refuses non-git", async ($: any, on: any) => {
  const vfs = createVirtualEnv();
  const clock = mock.clock(on, { now: Date.parse("2026-12-18T03:00:00Z") });
  wireVirtualHost(on, vfs, "sess-toggle");

  let forkCalls = 0;
  on("model.fork", () => {
    forkCalls++;
    return { value: { isAnswered: true, text: '{"show":false,"memory":null}' } };
  });

  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/not-a-repo" });
  const nonGitOn = await $.command.run({ command: "ysk", args: "on", cwd: "/not-a-repo" });
  expect(nonGitOn.isTextDisplayOnly).toBe(true);
  expect(nonGitOn.text).toContain("无法识别");

  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/repos/a" });
  for (let i = 1; i <= 5; i++) {
    await $.turn.complete({ turnId: `off-${i}`, reason: "answer", answer: "ok", durationMs: 10, isAborted: false, cwd: "/repos/a" });
  }
  expect(forkCalls).toBe(0);

  const onMsg = await $.command.run({ command: "ysk", args: "on", cwd: "/repos/a" });
  expect(onMsg.isTextDisplayOnly).toBe(true);
  expect(onMsg.text).toContain("Claude Code");
  expect(onMsg.text).toContain("5 轮");
  expect(onMsg.text).toContain("/ysk off");

  for (const dir of ["/repos/a-wt", "/repos/a/sub", "/repos/a-link"]) {
    const st = await $.command.run({ command: "ysk", args: "status", cwd: dir });
    expect(st.text).toContain("本端开关：开启");
    expect(st.text).toContain("Codex：关闭");
  }
  const stB = await $.command.run({ command: "ysk", args: "status", cwd: "/repos/b" });
  expect(stB.text).toContain("本端开关：关闭");
  await clock.settle();
});

test("counting rules: 10 turns, manual at 4, manual spanning 5->6, duplicate/subagent/aborted ignored", async ($: any, on: any) => {
  const vfs = createVirtualEnv();
  const clock = mock.clock(on, { now: Date.parse("2026-12-18T03:00:00Z") });
  wireVirtualHost(on, vfs, "sess-count");

  const forkPrompts: string[] = [];
  let holdFork = false;
  on("model.fork", async (_$: any, e: any) => {
    forkPrompts.push(e.prompt);
    if (holdFork) await clock.sleep(3000);
    return { value: { isAnswered: true, text: '{"show":false,"memory":null}' } };
  });

  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/repos/a" });
  await $.command.run({ command: "ysk", args: "on", cwd: "/repos/a" });

  await $.turn.complete({ turnId: "sub-1", agentId: "a1", reason: "answer", answer: "x", durationMs: 1, isAborted: false, cwd: "/repos/a" });
  await $.turn.complete({ turnId: "ab-1", reason: "aborted", answer: "", durationMs: 1, isAborted: true, cwd: "/repos/a" });
  await $.turn.complete({ turnId: "err-1", reason: "error", answer: "", durationMs: 1, isAborted: false, cwd: "/repos/a" });
  await $.turn.complete({ turnId: "t1", reason: "answer", answer: "a", durationMs: 1, isAborted: false, cwd: "/repos/a" });
  await $.turn.complete({ turnId: "t1", reason: "answer", answer: "a", durationMs: 1, isAborted: false, cwd: "/repos/a" });

  const st1 = await $.command.run({ command: "ysk", args: "status", cwd: "/repos/a" });
  expect(st1.text).toContain("本会话计数：1 / 5");

  for (let i = 2; i <= 4; i++) {
    await $.turn.complete({ turnId: `t${i}`, reason: "answer", answer: "a", durationMs: 1, isAborted: false, cwd: "/repos/a" });
  }
  await $.command.run({ command: "ysk", args: "check", cwd: "/repos/a" });
  await clock.settle();
  expect(forkPrompts.length).toBe(1);

  await $.turn.complete({ turnId: "t5", reason: "answer", answer: "a", durationMs: 1, isAborted: false, cwd: "/repos/a" });
  await clock.settle();
  expect(forkPrompts.length).toBe(2);

  for (let i = 6; i <= 9; i++) {
    await $.turn.complete({ turnId: `t${i}`, reason: "answer", answer: "a", durationMs: 1, isAborted: false, cwd: "/repos/a" });
  }
  holdFork = true;
  await $.command.run({ command: "ysk", args: "check", cwd: "/repos/a" });
  const busyRes = await $.command.run({ command: "ysk", args: "check", cwd: "/repos/a" });
  expect(busyRes.text).toContain("正在检查");
  await $.turn.complete({ turnId: "t10", reason: "answer", answer: "a", durationMs: 1, isAborted: false, cwd: "/repos/a" });
  expect(forkPrompts.length).toBe(3);

  holdFork = false;
  await clock.advance(3100);
  await $.turn.complete({ turnId: "t11", reason: "answer", answer: "a", durationMs: 1, isAborted: false, cwd: "/repos/a" });
  await clock.settle();
  expect(forkPrompts.length).toBe(4);
  expect(forkPrompts[3]).toContain("最近 6 轮");
});

test("AbovePrompt card, expand/feedback 0-6, draft-preserving discuss, memory edit/forget, dedup & stale invalidation", async ($: any, on: any) => {
  const vfs = createVirtualEnv();
  const clock = mock.clock(on, { now: Date.parse("2026-12-18T03:00:00Z") });
  wireVirtualHost(on, vfs, "sess-ui");

  let forkReplies: string[] = [
    JSON.stringify({
      show: true,
      tag: "alert",
      topic: "多实例进程内缓存一致性",
      scope: "project",
      title: "三个实例各自保存一份缓存",
      body: "更新后落到另一实例可能读到旧资料。",
      detail: "你要求三个实例立即可见，但更新只清本地 Map。",
      memory: { text: "部署三个实例，资料更新后立即可见。" },
    }),
    // Same topic with punctuation/case variation -> must be deduped within 30d
    JSON.stringify({
      show: true,
      tag: "alert",
      topic: "多实例进程内缓存一致性！",
      scope: "project",
      title: "重复主题测试",
      body: "不应展示",
      detail: "不应展示",
      memory: { text: "允许最多 3 秒延迟。", replace: 1 },
    }),
  ];
  let delayNextFork = false;
  on("model.fork", async () => {
    if (delayNextFork) await clock.sleep(2000);
    const text = forkReplies.shift() ?? '{"show":false,"memory":null}';
    return {
      value: {
        isAnswered: true,
        text,
        usage: { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 80, cache_creation_input_tokens: 0 },
      },
    };
  });

  let filledText = "";
  on("prompt.read", () => ({ value: { text: "我原来的草稿", cursor: 6 } }));
  on("prompt.fill", (_$: any, e: any) => {
    filledText = e.text;
    return { isFilled: true };
  });

  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/repos/a" });
  await $.command.run({ command: "ysk", args: "on", cwd: "/repos/a" });

  for (let i = 1; i <= 5; i++) {
    await $.turn.complete({ turnId: `u-${i}`, reason: "answer", answer: "ok", durationMs: 1, isAborted: false, cwd: "/repos/a" });
  }
  await clock.settle();

  const ui = await $.ui.mount({
    plugin: "you-should-know",
    component: "AbovePrompt",
    surface: "terminal",
    viewport: { columns: 100, rows: 30 },
    props: { bodyColumns: 80, isFocused: true, isCollapsed: false },
  });
  expect(await ui.find({ type: "Text", text: /三个实例各自保存一份缓存/ })).toBeDefined();
  expect(await ui.find({ key: "ysk-1-helpful" })).toBeUndefined();

  // Attempting 4 before expand is refused
  const early4 = await $.command.run({ command: "ysk", args: "4", cwd: "/repos/a" });
  expect(early4.text).toContain("先按 1 展开");

  // Discuss (3) preserves draft
  await ui.press({ key: "ysk-1-discuss" });
  expect(filledText).toContain("我原来的草稿");
  expect(filledText).toContain("三个实例各自保存一份缓存");

  // Expand (1) reveals detail and 4/5/6
  await ui.press({ key: "ysk-1-toggle" });
  expect(await ui.find({ key: "ysk-1-helpful" })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /更新只清本地 Map/ })).toBeDefined();

  // Action 6 with correction adds project memory, leaves global interests empty, closes card
  const wrongRes = await $.command.run({ command: "ysk", args: "6 权限由网关统一处理", cwd: "/repos/a" });
  expect(wrongRes.text).toContain("权限由网关统一处理");
  await ui.unmount();

  // Trigger 2nd fork: duplicate topic is skipped, memory replace: 1 updates note #1
  await $.command.run({ command: "ysk", args: "check", cwd: "/repos/a" });
  await clock.settle();
  const stDup = await $.command.run({ command: "ysk", args: "status", cwd: "/repos/a" });
  expect(stDup.text).toContain("30 天内已展示过相同主题");

  const memList = await $.command.run({ command: "ysk", args: "memory", cwd: "/repos/a" });
  expect(memList.text).toContain("允许最多 3 秒延迟。");
  expect(memList.text).toContain("权限由网关统一处理");

  // Edit and forget cancel/confirm
  const editRes = await $.command.run({ command: "ysk", args: "memory edit 1 允许最多 5 秒延迟。", cwd: "/repos/a" });
  expect(editRes.text).toContain("已更新第 1 条");
  await $.command.run({ command: "ysk", args: "forget 2", cwd: "/repos/a" });
  const cRes = await $.command.run({ command: "ysk", args: "forget cancel", cwd: "/repos/a" });
  expect(cRes.text).toContain("已取消");
  await $.command.run({ command: "ysk", args: "forget 2", cwd: "/repos/a" });
  const okDel = await $.command.run({ command: "ysk", args: "forget confirm", cwd: "/repos/a" });
  expect(okDel.text).toContain("已删除");

  // Off + re-on during in-flight fork invalidates old result
  delayNextFork = true;
  forkReplies.push(
    JSON.stringify({
      show: true,
      tag: "knowledge",
      topic: "迟到结果不应展示",
      scope: "global",
      title: "迟到标题",
      body: "迟到正文",
      detail: "迟到详情",
      memory: { text: "迟到便签不应写入" },
    })
  );
  await $.command.run({ command: "ysk", args: "check", cwd: "/repos/a" });
  await $.command.run({ command: "ysk", args: "off", cwd: "/repos/a-wt" });
  await $.command.run({ command: "ysk", args: "on", cwd: "/repos/a-wt" });
  await clock.advance(2500);
  const memAfterStale = await $.command.run({ command: "ysk", args: "memory", cwd: "/repos/a" });
  expect(memAfterStale.text).not.toContain("迟到便签不应写入");

  // Corrupted global.json is preserved and reported
  vfs.files.set("/data/ysk/global.json", "{broken");
  const brokenRes = await $.command.run({ command: "ysk", args: "memory", cwd: "/repos/a" });
  expect(brokenRes.text).toContain("已损坏");
  expect(vfs.files.get("/data/ysk/global.json")).toBe("{broken");
});

test("31 delivered reminders retain only latest 30 in /ysk history", async ($: any, on: any) => {
  const vfs = createVirtualEnv();
  const clock = mock.clock(on, { now: Date.parse("2026-12-18T03:00:00Z") });
  wireVirtualHost(on, vfs, "sess-hist");

  let n = 0;
  on("model.fork", () => {
    n++;
    return {
      value: {
        isAnswered: true,
        text: JSON.stringify({
          show: true,
          tag: "knowledge",
          topic: `独立主题-${n}`,
          scope: "project",
          title: `标题-${n}`,
          body: `正文-${n}`,
          detail: `详情-${n}`,
          memory: null,
        }),
      },
    };
  });

  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/repos/a" });
  await $.command.run({ command: "ysk", args: "on", cwd: "/repos/a" });

  for (let i = 1; i <= 31; i++) {
    await $.command.run({ command: "ysk", args: "check", cwd: "/repos/a" });
    await clock.settle();
    await $.command.run({ command: "ysk", args: "0", cwd: "/repos/a" });
  }

  const hist = await $.command.run({ command: "ysk", args: "", cwd: "/repos/a" });
  expect(hist.text).not.toContain("#1 [");
  expect(hist.text).toContain("#2 [");
  expect(hist.text).toContain("#31 [");
});
