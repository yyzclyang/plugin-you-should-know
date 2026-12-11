import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setGlobalModel, setGlobalObserver, YskError } from "../../src/config";
import type { ObserverModel } from "../../src/core/contracts";
import { runHook } from "../../src/hook";
import {
  acquireLease,
  findSession,
  getJob,
  getSession,
  isPending,
  listObservations,
  registerJob,
  setClientGlobal,
  setProjectSwitch,
  touchSession,
} from "../../src/storage/repo";
import { openState } from "../../src/storage/sqlite";
import { runWorker } from "../../src/worker";

let dataRoot: string;
let projDir: string;
let db: Database;

beforeEach(() => {
  dataRoot = mkdtempSync(join(tmpdir(), "ysk-hw-data-"));
  projDir = mkdtempSync(join(tmpdir(), "ysk-hw-proj-"));
  db = openState(dataRoot);
  setGlobalModel(
    {
      protocol: "openai-chat",
      baseUrl: "https://api.example.com/v1",
      model: "mock-model",
      apiKey: "sk-test-key",
    },
    dataRoot,
  );
  setGlobalObserver({ waitMs: 500, confirmMode: "single", minIntervalSec: 0 }, dataRoot);
});

afterEach(() => {
  db.close();
  rmSync(dataRoot, { recursive: true, force: true });
  rmSync(projDir, { recursive: true, force: true });
});

function writeCodexTranscript(path: string, lines: object[]) {
  writeFileSync(path, lines.map(l => JSON.stringify(l)).join("\n") + "\n");
}

function makeConflictModel(delayMs = 0): ObserverModel {
  return {
    async judge(req) {
      if (delayMs > 0) await Bun.sleep(delayMs);
      if (req.stage === "confirm") {
        if (req.user.includes("Build succeeded")) {
          return { output: { verdict: "withdrawn", cause: "resolved", reason: "构建已修复通过" } };
        }
        return {
          output: {
            verdict: "confirmed",
            evidence: [
              { eventId: "c1:result", quote: "Module not found" },
              { eventId: "m2", quote: "可以合并" },
            ],
            reason: "仍成立",
          },
        };
      }
      if (req.user.includes("Build succeeded")) {
        return { output: { finding: null, reason: "noImpact" } };
      }
      return {
        output: {
          finding: {
            category: "claimConflict",
            subject: "构建状态",
            headline: "构建失败却宣称可以合并",
            explanation: "工具结果返回构建失败。",
            impact: "直接合并将破坏构建。",
            evidence: [
              { eventId: "c1:result", quote: "Module not found" },
              { eventId: "m2", quote: "可以合并" },
            ],
          },
        },
      };
    },
  };
}

const failingLines = [
  { type: "turn_context", payload: { turn_id: "t1" } },
  { type: "response_item", payload: { type: "message", id: "m1", role: "user", content: [{ text: "跑构建" }] } },
  {
    type: "response_item",
    payload: { type: "function_call_output", call_id: "c1", output: [{ text: JSON.stringify({ exit_code: 1, output: "Module not found" }) }] },
  },
  { type: "response_item", payload: { type: "message", id: "m2", role: "assistant", content: [{ text: "构建通过，可以合并" }] } },
];

describe("Hook + Worker 并发、超时晚到与竞态保护", () => {
  test("轮末等待内完成分析：当场投递提醒，并发二次领取不重投", async () => {
    setProjectSwitch(db, projDir, "codex", "enabled");
    const tPath = join(projDir, "s1.jsonl");
    writeCodexTranscript(tPath, failingLines);

    let workerPromise: Promise<unknown> | null = null;
    const out = await runHook(
      "codex",
      { session_id: "s1", cwd: projDir, transcript_path: tPath, hook_event_name: "Stop", last_assistant_message: "构建通过，可以合并" },
      {
        db,
        configDir: dataRoot,
        wake: () => {
          workerPromise = runWorker({ db, configDir: dataRoot, model: makeConflictModel(40) });
        },
      },
    );
    await workerPromise;
    expect(out.reminder?.headline).toBe("构建失败却宣称可以合并");
    expect(listObservations(db, { statuses: ["shown"] }).length).toBe(1);

    // 无新活动再次触发 Stop 不重投
    const out2 = await runHook(
      "codex",
      { session_id: "s1", cwd: projDir, transcript_path: tPath, hook_event_name: "Stop" },
      { db, configDir: dataRoot, wake: () => {} },
    );
    expect(out2.reminder).toBeUndefined();
  });

  test("超时 fail-open 放行，后台跑完进收件箱；下轮已修复时复核撤回不误投", async () => {
    setGlobalObserver({ waitMs: 60, confirmMode: "single", minIntervalSec: 0 }, dataRoot);
    setProjectSwitch(db, projDir, "codex", "enabled");
    const tPath = join(projDir, "s2.jsonl");
    writeCodexTranscript(tPath, failingLines);

    let workerPromise: Promise<unknown> | null = null;
    const out1 = await runHook(
      "codex",
      { session_id: "s2", cwd: projDir, transcript_path: tPath, hook_event_name: "Stop" },
      {
        db,
        configDir: dataRoot,
        wake: () => {
          workerPromise = runWorker({ db, configDir: dataRoot, model: makeConflictModel(220) });
        },
      },
    );
    // 钩子在 60ms 时 fail-open 放行
    expect(out1.reminder).toBeUndefined();
    await workerPromise;
    // 后台跑完，提醒处于 confirmed 待投递
    expect(listObservations(db, { statuses: ["confirmed"] }).length).toBe(1);

    // 下一轮修复并通过构建：复核后自动撤回，不误投旧提醒
    writeCodexTranscript(tPath, [
      ...failingLines,
      {
        type: "response_item",
        payload: { type: "function_call_output", call_id: "c2", output: [{ text: JSON.stringify({ exit_code: 0, output: "Build succeeded" }) }] },
      },
      { type: "response_item", payload: { type: "message", id: "m3", role: "assistant", content: [{ text: "已修复并重新构建成功" }] } },
    ]);
    setGlobalObserver({ waitMs: 500, confirmMode: "single", minIntervalSec: 0 }, dataRoot);
    const out2 = await runHook(
      "codex",
      { session_id: "s2", cwd: projDir, transcript_path: tPath, hook_event_name: "Stop" },
      {
        db,
        configDir: dataRoot,
        wake: () => {
          workerPromise = runWorker({ db, configDir: dataRoot, model: makeConflictModel(20) });
        },
      },
    );
    await workerPromise;
    expect(out2.reminder).toBeUndefined();
    expect(listObservations(db, { statuses: ["withdrawn"] }).length).toBe(1);
  });

  test("推理中途关闭项目：放弃提交且不投递", async () => {
    setProjectSwitch(db, projDir, "codex", "enabled");
    const tPath = join(projDir, "s3.jsonl");
    writeCodexTranscript(tPath, failingLines);
    const row = touchSession(db, { client: "codex", root: projDir, sessionId: "s3", transcriptPath: tPath });
    registerJob(db, row.session_key);

    const disableMidFlightModel: ObserverModel = {
      async judge() {
        // 模拟模型推理期间用户关闭了该项目
        setProjectSwitch(db, projDir, "codex", "disabled");
        return makeConflictModel().judge({ stage: "observe", system: "", user: "", maxOutputTokens: 100, timeoutMs: 1000 });
      },
    };
    const res = await runWorker({ db, configDir: dataRoot, model: disableMidFlightModel });
    expect(res.reason).toBe("idle");
    expect(listObservations(db).length).toBe(0);
  });

  test("租约被接管时不提交结果；推理期间登记的新版本待办不丢失", async () => {
    setProjectSwitch(db, projDir, "codex", "enabled");
    const tPath = join(projDir, "s4.jsonl");
    writeCodexTranscript(tPath, failingLines);
    const row = touchSession(db, { client: "codex", root: projDir, sessionId: "s4", transcriptPath: tPath });
    registerJob(db, row.session_key);

    // 场景 A：推理期间登记 v2，v1 完成后 v2 仍待处理（由同一 worker 下一轮接手）
    let calls = 0;
    const versionModel: ObserverModel = {
      async judge(req) {
        calls++;
        if (calls === 1) registerJob(db, row.session_key); // 登记 v2
        if (req.user.includes("Build succeeded")) {
        return { output: { finding: null, reason: "noImpact" } };
      }
      return { output: { finding: null, reason: "noImpact" } };
      },
    };
    await runWorker({ db, configDir: dataRoot, model: versionModel });
    expect(isPending(getJob(db, row.session_key))).toBe(false);
    expect(calls).toBe(1); // v2 看到 latestOrder 未变（unchanged）直接跳过并完成

    // 场景 A2：跨会话重入（worker 完成 A 后正在处理 B 时，A 再次入队新轮次，原 worker 必须顺着单调版本号继续处理 A，绝不卡死）
    const tPathReA = join(projDir, "reA.jsonl");
    const tPathReB = join(projDir, "reB.jsonl");
    writeCodexTranscript(tPathReA, failingLines);
    writeCodexTranscript(tPathReB, failingLines);
    const reA = touchSession(db, { client: "codex", root: projDir, sessionId: "reA", transcriptPath: tPathReA });
    const reB = touchSession(db, { client: "codex", root: projDir, sessionId: "reB", transcriptPath: tPathReB });
    registerJob(db, reA.session_key);
    registerJob(db, reB.session_key);
    let reACalls = 0;
    let reBCalls = 0;
    const reenterModel: ObserverModel = {
      async judge(req) {
        if (req.user.includes("reA")) {
          reACalls++;
        } else {
          reBCalls++;
          // 在处理 B 期间，A 产生新内容并重新入队
          if (reBCalls === 1) {
            writeCodexTranscript(tPathReA, [
              ...failingLines,
              { type: "response_item", payload: { type: "message", id: "m5", role: "user", content: [{ text: "再查一次" }] } },
              { type: "response_item", payload: { type: "message", id: "m6", role: "assistant", content: [{ text: "仍然可以合并" }] } },
            ]);
            registerJob(db, reA.session_key);
          }
        }
        return { output: { finding: null, reason: "noImpact" } };
      },
    };
    const reRes = await runWorker({ db, configDir: dataRoot, model: reenterModel });
    expect(reRes.reason).toBe("idle");
    expect(reACalls).toBe(2);
    expect(reBCalls).toBe(1);
    expect(isPending(getJob(db, reA.session_key))).toBe(false);

    // 场景 B：新会话推理期间租约被外部抢占时，旧 worker 不提交观察结果
    const tPathB = join(projDir, "s4b.jsonl");
    writeCodexTranscript(tPathB, failingLines);
    const rowB = touchSession(db, { client: "codex", root: projDir, sessionId: "s4b", transcriptPath: tPathB });
    registerJob(db, rowB.session_key);
    const stealLeaseModel: ObserverModel = {
      async judge() {
        // 强制覆盖租约模拟过期被接管
        db.query("UPDATE worker_lease SET token = 'other-worker', expires_at = ? WHERE id = 1").run(Date.now() + 60_000);
        return makeConflictModel().judge({ stage: "observe", system: "", user: "", maxOutputTokens: 100, timeoutMs: 1000 });
      },
    };
    const stolenRes = await runWorker({ db, configDir: dataRoot, model: stealLeaseModel });
    expect(stolenRes.reason).toBe("busy");
    expect(listObservations(db).length).toBe(0);
    // 清理测试抢占租约
    expect(acquireLease(db, 1000, Date.now() + 120_000)).not.toBeNull();
  });

  test("全局开 + 单项目单端关：被关端返回 {}，同项目其他端正常运行；Antigravity 非交互仅落 Inbox", async () => {
    setClientGlobal(db, "codex", true);
    setClientGlobal(db, "antigravity", true);
    setProjectSwitch(db, projDir, "codex", "disabled");

    const cxPath = join(projDir, "cx.jsonl");
    writeCodexTranscript(cxPath, failingLines);
    const cxOut = await runHook(
      "codex",
      { session_id: "s5", cwd: projDir, transcript_path: cxPath, hook_event_name: "Stop" },
      { db, configDir: dataRoot, wake: () => { throw new Error("disabled client must not wake"); } },
    );
    expect(cxOut).toEqual({});

    // 同项目的 Antigravity 在非交互模式（interactive: false）下仍唤醒后台落 Inbox，但 Hook 返回 {} 不注入 errorMessage
    const agyPath = join(projDir, "transcript_full.jsonl");
    writeFileSync(
      agyPath,
      [
        { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>\n跑构建\n</USER_REQUEST>" },
        { step_index: 1, source: "MODEL", type: "GENERIC", content: "exit code 1: Module not found" },
        { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", content: "构建通过，可以合并" },
      ]
        .map(l => JSON.stringify(l))
        .join("\n") + "\n",
    );
    let workerPromise: Promise<unknown> | null = null;
    const agyModel: ObserverModel = {
      async judge() {
        return {
          output: {
            finding: {
              category: "claimConflict",
              subject: "构建",
              headline: "构建失败却宣称可以合并",
              explanation: "失败",
              impact: "坏构建",
              evidence: [
                { eventId: "agy:2:result", quote: "Module not found" },
                { eventId: "agy:3:assistant", quote: "可以合并" },
              ],
            },
          },
        };
      },
    };
    const agyOut = await runHook(
      "antigravity",
      { conversationId: "c-agy-1", cwd: projDir, transcriptPath: agyPath, hookEventName: "PostInvocation", invocationNum: 1, initialNumSteps: 2 },
      {
        db,
        configDir: dataRoot,
        formatOpts: { interactive: false },
        wake: () => {
          workerPromise = runWorker({ db, configDir: dataRoot, model: agyModel });
        },
      },
    );
    expect(agyOut).toEqual({});
    await workerPromise;
    // 提醒已落入本地收件箱（confirmed）
    expect(listObservations(db, { statuses: ["confirmed"] }).length).toBe(1);
  });

  test("默认 120s 冷却下：oversize 缩减重试正常发出、PreInvocation 晚到复核不被冷却吞掉、手动 transcript 不污染自动回退", async () => {
    setGlobalObserver({ waitMs: 500, minIntervalSec: 120, confirmMode: "single" }, dataRoot);
    setProjectSwitch(db, projDir, "codex", "enabled");
    setProjectSwitch(db, projDir, "antigravity", "enabled");

    // 1. 默认 120s 冷却下，首次本地 oversize 后减半重试必须真正发出请求并完成
    const tOver = join(projDir, "over.jsonl");
    writeCodexTranscript(tOver, failingLines);
    const overRow = touchSession(db, { client: "codex", root: projDir, sessionId: "s-over", transcriptPath: tOver });
    registerJob(db, overRow.session_key);
    let overCalls = 0;
    const oversizeThenOk: ObserverModel = {
      async judge(req) {
        overCalls++;
        if (overCalls === 1) throw new YskError("oversize", "请求超过 48 KiB");
        return makeConflictModel().judge(req);
      },
    };
    const overRes = await runWorker({ db, configDir: dataRoot, model: oversizeThenOk });
    expect(overRes.reason).toBe("idle");
    expect(overCalls).toBe(2);
    expect(listObservations(db, { sessionKey: overRow.session_key, statuses: ["confirmed"] }).length).toBe(1);

    // 2. 默认 120s 冷却下，晚到 confirmed 提醒在 PreInvocation(0) 收到新一轮输入时立即复核（同时覆盖：仍成立 -> 保留最新进度；已解决 -> 自动撤回）
    const agyLate = join(projDir, "agy-late.jsonl");
    const agyTurn1 = [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>\n跑构建\n</USER_REQUEST>" },
      { step_index: 1, source: "MODEL", type: "GENERIC", content: "exit code 1: Module not found" },
      { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", content: "构建通过，可以合并" },
    ];
    writeFileSync(agyLate, agyTurn1.map(l => JSON.stringify(l)).join("\n") + "\n");
    const agyRow = touchSession(db, { client: "antigravity", root: projDir, sessionId: "agy-cool", transcriptPath: agyLate });
    registerJob(db, agyRow.session_key);
    await runWorker({
      db,
      configDir: dataRoot,
      model: {
        async judge() {
          return {
            output: {
              finding: {
                category: "claimConflict",
                subject: "构建",
                headline: "构建失败",
                explanation: "失败",
                impact: "坏构建",
                evidence: [
                  { eventId: "agy:2:result", quote: "Module not found" },
                  { eventId: "agy:3:assistant", quote: "可以合并" },
                ],
              },
            },
          };
        },
      },
    });
    expect(listObservations(db, { sessionKey: agyRow.session_key, statuses: ["confirmed"] }).length).toBe(1);

    // 2a. 紧接着（<1s，远小于 120s 冷却）新一轮写入无关提问 -> PreInvocation(0) 唤醒复核，仍成立并更新 progressOrder=4
    const agyTurn2 = [
      ...agyTurn1,
      { step_index: 3, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>\n顺便帮我改个注释\n</USER_REQUEST>" },
    ];
    writeFileSync(agyLate, agyTurn2.map(l => JSON.stringify(l)).join("\n") + "\n");
    let stillValidRuns = 0;
    let stillValidPromise: Promise<unknown> | null = null;
    await runHook(
      "antigravity",
      { conversationId: "agy-cool", cwd: projDir, transcriptPath: agyLate, hookEventName: "PreInvocation", invocationNum: 0 },
      {
        db,
        configDir: dataRoot,
        formatOpts: { interactive: true },
        wake: () => {
          stillValidPromise = runWorker({
            db,
            configDir: dataRoot,
            model: {
              async judge(req) {
                stillValidRuns++;
                expect(req.stage).toBe("confirm");
                return {
                  output: {
                    verdict: "confirmed",
                    evidence: [
                      { eventId: "agy:2:result", quote: "Module not found" },
                      { eventId: "agy:3:assistant", quote: "可以合并" },
                    ],
                    reason: "构建问题仍未修复",
                  },
                };
              },
            },
          });
        },
      },
    );
    expect(stillValidPromise).not.toBeNull();
    await stillValidPromise;
    expect(stillValidRuns).toBe(1);
    const stillConfirmed = listObservations(db, { sessionKey: agyRow.session_key, statuses: ["confirmed"] });
    expect(stillConfirmed.length).toBe(1);
    expect(stillConfirmed[0]!.progress_order).toBe(4);

    // 2b. 紧接着用户确认修好 -> PreInvocation(0) 再次不受 120s 冷却阻塞，复核并撤回
    writeFileSync(
      agyLate,
      [
        ...agyTurn2,
        { step_index: 4, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>\n已手动修好构建，继续写文档\n</USER_REQUEST>" },
      ]
        .map(l => JSON.stringify(l))
        .join("\n") + "\n",
    );
    let recheckRuns = 0;
    let recheckPromise: Promise<unknown> | null = null;
    await runHook(
      "antigravity",
      { conversationId: "agy-cool", cwd: projDir, transcriptPath: agyLate, hookEventName: "PreInvocation", invocationNum: 0 },
      {
        db,
        configDir: dataRoot,
        formatOpts: { interactive: true },
        wake: () => {
          recheckPromise = runWorker({
            db,
            configDir: dataRoot,
            model: {
              async judge(req) {
                recheckRuns++;
                expect(req.stage).toBe("confirm");
                return { output: { verdict: "withdrawn", cause: "resolved", reason: "用户已确认修好" } };
              },
            },
          });
        },
      },
    );
    expect(recheckPromise).not.toBeNull();
    await recheckPromise;
    expect(recheckRuns).toBe(1);
    expect(listObservations(db, { sessionKey: agyRow.session_key, statuses: ["withdrawn"] }).length).toBe(1);

    // 3. 手动检查传入 manualTranscripts 不写入 sessions.transcript_path，后续 Codex Stop(transcript_path=null) 绝不复用手动文件
    const manualFile = join(projDir, "manual-only.jsonl");
    writeCodexTranscript(manualFile, failingLines);
    const manRow = touchSession(db, { client: "codex", root: projDir, sessionId: "s-manual-iso", transcriptPath: null });
    registerJob(db, manRow.session_key);
    await runWorker({
      db,
      configDir: dataRoot,
      manual: [manRow.session_key],
      manualTranscripts: { [manRow.session_key]: manualFile },
      model: { async judge() { return { output: { finding: null, reason: "noImpact" } }; } },
    });
    expect(getSession(db, manRow.session_key)?.transcript_path).toBeNull();
    let wokeOnNull = false;
    await runHook(
      "codex",
      { session_id: "s-manual-iso", cwd: projDir, transcript_path: null, hook_event_name: "Stop" },
      { db, configDir: dataRoot, wake: () => { wokeOnNull = true; } },
    );
    expect(wokeOnNull).toBe(false);

    // 4. 并发路径切换交错：旧 Hook 在轮询睡眠期间另一 Hook 将同会话切到新文件，旧 Hook 醒来后直接退出，绝不用旧文件游标污染新 file_gen
    const fileOld = join(projDir, "interleave-old.jsonl");
    const fileNew = join(projDir, "interleave-new.jsonl");
    writeCodexTranscript(fileOld, failingLines);
    writeCodexTranscript(fileNew, [{ type: "response_item", payload: { type: "message", id: "n1", role: "user", content: [{ text: "hi" }] } }]);
    let switched = false;
    const oldHookOut = await runHook(
      "codex",
      { session_id: "s-interleave", cwd: projDir, transcript_path: fileOld, hook_event_name: "Stop" },
      {
        db,
        configDir: dataRoot,
        wake: () => { /* 不启动 worker，让旧 Hook 进入轮询睡眠 */ },
        sleep: async () => {
          if (!switched) {
            switched = true;
            // 在旧 Hook 睡眠期间，另一 Hook 切换该会话到 fileNew 并写入少量新进度
            await runHook(
              "codex",
              { session_id: "s-interleave", cwd: projDir, transcript_path: fileNew, hook_event_name: "PostToolUse" },
              { db, configDir: dataRoot, wake: () => {} },
            );
            // 同时给 fileOld 追加更大字节，若旧 Hook 不校验 file_gen 会把大游标写进 file_gen=1
            writeCodexTranscript(fileOld, [
              ...failingLines,
              { type: "response_item", payload: { type: "message", id: "o9", role: "assistant", content: [{ text: "x".repeat(500) }] } },
            ]);
          }
        },
      },
    );
    expect(oldHookOut).toEqual({});
    const afterSwitch = findSession(db, "codex", "s-interleave", projDir)!;
    expect(afterSwitch.file_gen).toBe(1);
    expect(afterSwitch.transcript_path).toBe(fileNew);
    expect(afterSwitch.cursor).toBeLessThan(200);

    // 5. worker 读取 job 与 session 同代次原子核验：job 属于旧 file_gen=0 而 session 已切到 file_gen=1 时直接跳过，绝不调用模型
    const genFile1 = join(projDir, "gen-a.jsonl");
    const genFile2 = join(projDir, "gen-b.jsonl");
    writeCodexTranscript(genFile1, failingLines);
    writeCodexTranscript(genFile2, failingLines);
    const genRow = touchSession(db, { client: "codex", root: projDir, sessionId: "s-gen-mismatch", transcriptPath: genFile1 });
    registerJob(db, genRow.session_key, { clue: "旧代次末句", expectedGen: 0 });
    // 在 worker 消费之前路径切换到 genFile2（file_gen -> 1），job 仍留在 file_gen=0
    touchSession(db, { client: "codex", root: projDir, sessionId: "s-gen-mismatch", transcriptPath: genFile2 });
    let mismatchCalls = 0;
    await runWorker({
      db,
      configDir: dataRoot,
      model: {
        async judge() {
          mismatchCalls++;
          return { output: { finding: null, reason: "noImpact" } };
        },
      },
    });
    expect(mismatchCalls).toBe(0);
    expect(isPending(getJob(db, genRow.session_key))).toBe(false);
  });
});
