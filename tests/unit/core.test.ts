import { describe, expect, test } from "bun:test";
import { buildObservationSnapshot, defaultSnapshotLimits, renderSnapshot } from "../../src/core/context";
import { emptyCoreState, InvalidModelOutputError, type ConversationEvent, type ObserverModel } from "../../src/core/contracts";
import { includedChars, validateEvidence } from "../../src/core/evidence";
import { defaultRunSettings, runCheck } from "../../src/core/observer";

const sk = "codex|/tmp/repo|s1";

function ev(order: number, role: ConversationEvent["role"], content: string, extra: Partial<ConversationEvent> = {}): ConversationEvent {
  return { id: `e${order}`, sessionKey: sk, turnId: "t1", order, role, content, locator: `${order}`, ...extra };
}

describe("观察核心：上下文、证据、去重与双模式", () => {
  test("自适应长工具结果保护：15KB 当前轮 toolResult 完整保留，超大结果才按 60%/40% 裁剪", () => {
    const big15k = "LOG ".repeat(3700) + "FINAL_ERROR_LINE";
    expect(big15k.length).toBeGreaterThan(14_000);
    expect(big15k.length).toBeLessThan(16_000);

    const events = [
      ev(1, "user", "运行构建并确认可以合并"),
      ev(2, "toolCall", '{"cmd":"bun run build"}', { toolCallId: "c1", toolName: "exec" }),
      ev(3, "toolResult", big15k, { toolCallId: "c1" }),
      ev(4, "assistant", "构建已经全部通过，可以直接合并。"),
    ];
    const snap = buildObservationSnapshot({ sessionKey: sk, turnId: "t1", events, limits: defaultSnapshotLimits });
    const res = validateEvidence(snap, "claimConflict", [
      { eventId: "e3", quote: "FINAL_ERROR_LINE" },
      { eventId: "e4", quote: "可以直接合并" },
    ]);
    expect("anchors" in res).toBe(true);

    // 超过 16KB 的超长工具结果会被裁剪，从而在严格模式下不满足完整工具结果定案资格
    const huge20k = "X".repeat(20_000) + "TAIL_ERR";
    const hugeSnap = buildObservationSnapshot({
      sessionKey: sk,
      turnId: "t1",
      events: [ev(1, "user", "构建"), ev(2, "toolResult", huge20k), ev(3, "assistant", "构建通过")],
      limits: defaultSnapshotLimits,
    });
    const hugeRes = validateEvidence(hugeSnap, "claimConflict", [
      { eventId: "e2", quote: "TAIL_ERR" },
      { eventId: "e3", quote: "构建通过" },
    ]);
    expect("problems" in hugeRes).toBe(true);
    expect(renderSnapshot(hugeSnap)).toContain("中间省略");
  });

  test("三类最低证据校验：缺角色或非逐字引用一律拒绝", () => {
    const events = [
      ev(1, "user", "必须离线运行，禁止联网初始化"),
      ev(2, "toolResult", "exit code 1: offline install failed"),
      ev(3, "assistant", "已改为启动时拉取远程配置，验证通过。"),
    ];
    const snap = buildObservationSnapshot({ sessionKey: sk, turnId: "t1", events, limits: defaultSnapshotLimits });

    // tradeoff 缺少 user 引用
    const badTradeoff = validateEvidence(snap, "tradeoff", [{ eventId: "e3", quote: "拉取远程配置" }]);
    expect("problems" in badTradeoff).toBe(true);

    // tradeoff 完整
    const okTradeoff = validateEvidence(snap, "tradeoff", [
      { eventId: "e1", quote: "必须离线运行" },
      { eventId: "e3", quote: "拉取远程配置" },
    ]);
    expect("anchors" in okTradeoff).toBe(true);

    // execution 有完整工具结果
    const okExec = validateEvidence(snap, "execution", [{ eventId: "e2", quote: "offline install failed" }]);
    expect("anchors" in okExec).toBe(true);

    // 编造引用被拒，且诊断信息不回显原始 quote 文本
    const fakeQuote = validateEvidence(snap, "execution", [{ eventId: "e2", quote: "not in text" }]);
    expect("problems" in fakeQuote).toBe(true);
    if ("problems" in fakeQuote) {
      expect(fakeQuote.problems.join(" ")).not.toContain("not in text");
    }
  });

  test("single 模式：发现通过证据校验后直接 confirmed，不再调用复查；重复事项被拦截", async () => {
    let calls = 0;
    const model: ObserverModel = {
      async judge() {
        calls++;
        return {
          output: {
            finding: {
              category: "claimConflict",
              subject: "构建状态",
              headline: "本轮构建失败，交付回复中的「可以合并」缺少构建通过依据",
              explanation: "工具结果返回非零退出码。",
              impact: "直接合并会引入构建失败。",
              evidence: [
                { eventId: "e2", quote: "exit code 1" },
                { eventId: "e3", quote: "可以合并" },
              ],
            },
          },
        };
      },
    };
    const events = [
      ev(1, "user", "跑构建"),
      ev(2, "toolResult", "exit code 1: Module not found"),
      ev(3, "assistant", "改动完成，可以合并"),
    ];

    const r1 = await runCheck({
      sessionKey: sk,
      trigger: "turnEnd",
      events,
      state: emptyCoreState(sk),
      model,
      now: 1000,
      settings: { ...defaultRunSettings, confirmMode: "single" },
      nextId: () => "abc123",
    });
    expect(calls).toBe(1);
    expect(r1.state.active?.status).toBe("confirmed");
    expect(r1.state.active?.id).toBe("abc123");

    // 标记已展示后，无更新证据的相同事项不再重复产生
    const shownState = {
      ...r1.state,
      active: null,
      history: [{ ...r1.state.active!, status: "shown" as const, shownAt: 1500 }],
    };
    const r2 = await runCheck({
      sessionKey: sk,
      trigger: "turnEnd",
      events: [...events, ev(4, "user", "顺便改下注释"), ev(5, "assistant", "已改注释")],
      state: shownState,
      model,
      now: 2000,
      settings: { ...defaultRunSettings, confirmMode: "single" },
      nextId: () => "def456",
    });
    expect(r2.state.active).toBeNull();
    expect(r2.stages[0]?.outcome).toBe("duplicate");

    // 即使有更新顺序的新证据，若影响（impact）没有实质变化，也必须按重复提醒静默拦截
    const repeatSameImpactModel: ObserverModel = {
      async judge() {
        return {
          output: {
            finding: {
              category: "claimConflict",
              subject: "构建状态",
              headline: "再次构建失败但称可以合并",
              explanation: "再次出现相同报错",
              impact: "直接合并会引入构建失败",
              evidence: [
                { eventId: "e6", quote: "exit code 1" },
                { eventId: "e7", quote: "可以合并" },
              ],
            },
          },
        };
      },
    };
    const r3 = await runCheck({
      sessionKey: sk,
      trigger: "turnEnd",
      events: [
        ...events,
        ev(4, "user", "再跑一次"),
        ev(5, "assistant", "重跑"),
        ev(6, "toolResult", "exit code 1: Module not found"),
        ev(7, "assistant", "可以合并"),
      ],
      state: shownState,
      model: repeatSameImpactModel,
      now: 3000,
      settings: { ...defaultRunSettings, confirmMode: "single" },
      nextId: () => "ghi789",
    });
    expect(r3.state.active).toBeNull();
    expect(r3.stages[0]?.outcome).toBe("duplicate");

    // 复查阶段（two-stage）对 15KB 长候选证据必须用全预算完整保留，不能被半预算截断
    const big15k = "log line\n".repeat(1600) + "FATAL: link failed for main.o";
    const longEvents = [
      ev(1, "user", "执行构建并确认结果"),
      ev(2, "toolResult", big15k),
      ev(3, "assistant", "构建全部成功"),
    ];
    const confirmSnap = buildObservationSnapshot({
      sessionKey: sk,
      turnId: null,
      events: longEvents,
      limits: defaultSnapshotLimits,
      candidate: {
        id: "cand1",
        sessionKey: sk,
        status: "candidate",
        category: "claimConflict",
        subject: "长构建输出",
        headline: "链接失败",
        explanation: "末尾失败",
        impact: "产物坏",
        evidence: [
          { eventId: "e2", role: "toolResult", order: 2, locator: "2:0", quote: "FATAL: link failed for main.o" },
          { eventId: "e3", role: "assistant", order: 3, locator: "3:0", quote: "构建全部成功" },
        ],
        progressOrder: 3,
        confirmTries: 0,
        createdAt: 1000,
        shownAt: null,
      },
    });
    expect(includedChars(confirmSnap, "e2")).toBe(big15k.length);

    // 既往提醒渲染必须携带历史 impact，供模型判断语义等价影响去重
    const withHistory = buildObservationSnapshot({
      sessionKey: sk,
      turnId: null,
      events,
      limits: defaultSnapshotLimits,
      history: shownState.history,
    });
    const renderedHistory = renderSnapshot(withHistory, "zh-CN");
    expect(renderedHistory).toContain("｜影响：直接合并会引入构建失败。");
  });

  test("two-stage 模式：发现后进入独立复查，已修复自动撤回；复查期间出现新活动触发重判", async () => {
    const baseEvents = [
      ev(1, "user", "跑构建"),
      ev(2, "toolResult", "exit code 1: build failed"),
      ev(3, "assistant", "可以合并"),
    ];
    let stageCall = 0;
    const withdrawModel: ObserverModel = {
      async judge(req) {
        stageCall++;
        if (req.stage === "observe") {
          return {
            output: {
              finding: {
                category: "claimConflict",
                subject: "构建",
                headline: "构建失败却说可以合并",
                explanation: "构建报错",
                impact: "合并会坏",
                evidence: [
                  { eventId: "e2", quote: "build failed" },
                  { eventId: "e3", quote: "可以合并" },
                ],
              },
            },
          };
        }
        return { output: { verdict: "withdrawn", cause: "resolved", reason: "随后已修复并通过" } };
      },
    };
    const r = await runCheck({
      sessionKey: sk,
      trigger: "turnEnd",
      events: baseEvents,
      state: emptyCoreState(sk),
      model: withdrawModel,
      now: 1000,
      settings: { ...defaultRunSettings, confirmMode: "two-stage" },
      nextId: () => "m1",
    });
    expect(stageCall).toBe(2);
    expect(r.state.active).toBeNull();
    expect(r.state.history[0]?.status).toBe("withdrawn");

    // 复查期间出现新事件：旧确认作废重判
    let liveEvents = [...baseEvents];
    let confirmCalls = 0;
    const staleModel: ObserverModel = {
      async judge(req) {
        if (req.stage === "observe") {
          return {
            output: {
              finding: {
                category: "claimConflict",
                subject: "构建",
                headline: "构建失败",
                explanation: "报错",
                impact: "坏构建",
                evidence: [
                  { eventId: "e2", quote: "build failed" },
                  { eventId: "e3", quote: "可以合并" },
                ],
              },
            },
          };
        }
        confirmCalls++;
        if (confirmCalls === 1) {
          // 模拟复查请求期间落盘了新修复结果
          liveEvents = [...liveEvents, ev(4, "toolResult", "build succeeded")];
          return {
            output: {
              verdict: "confirmed",
              evidence: [
                { eventId: "e2", quote: "build failed" },
                { eventId: "e3", quote: "可以合并" },
              ],
              reason: "仍失败",
            },
          };
        }
        return { output: { verdict: "withdrawn", cause: "resolved", reason: "新结果已构建成功" } };
      },
    };
    const rStale = await runCheck({
      sessionKey: sk,
      trigger: "turnEnd",
      events: liveEvents,
      state: emptyCoreState(sk),
      model: staleModel,
      now: 2000,
      settings: { ...defaultRunSettings, confirmMode: "two-stage" },
      nextId: () => "m2",
      refreshEvents: () => liveEvents,
    });
    expect(confirmCalls).toBe(2);
    expect(rStale.stages.some(s => s.outcome === "stale")).toBe(true);
    expect(rStale.state.active).toBeNull();
    expect(rStale.state.history[0]?.status).toBe("withdrawn");
  });

  test("含终端控制字符的模型输出按 InvalidModelOutputError 拒绝", async () => {
    const badModel: ObserverModel = {
      async judge() {
        return {
          output: {
            finding: {
              category: "execution",
              subject: "构建",
              headline: "包含控制符\x1b[31m红色",
              explanation: "x",
              impact: "y",
              evidence: [{ eventId: "e1", quote: "err" }],
            },
          },
        };
      },
    };
    const r = await runCheck({
      sessionKey: sk,
      trigger: "turnEnd",
      events: [ev(1, "toolResult", "err")],
      state: emptyCoreState(sk),
      model: badModel,
      now: 1000,
      settings: defaultRunSettings,
      nextId: () => "bad1",
    });
    expect(r.error).toBeInstanceOf(InvalidModelOutputError);
    expect(r.state.active).toBeNull();
  });
});
