import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireLease,
  addDiagnostic,
  clearProjectSwitch,
  countChecksSince,
  effectiveSwitch,
  findSession,
  finishJob,
  getJob,
  getObservation,
  getSession,
  isPending,
  leaseToken,
  listObservations,
  pendingJobs,
  recentDiagnostics,
  recordCheck,
  registerJob,
  releaseLease,
  renewLease,
  setClientGlobal,
  setProgress,
  setProjectSwitch,
  touchSession,
  updateObserveMeta,
  upsertObservation,
} from "../../src/storage/repo";
import { openState, tx } from "../../src/storage/sqlite";

let dir: string;
let db: Database;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ysk-db-"));
  db = openState(dir);
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("SQLite 状态与并发原语", () => {
  test("三态启停：全局开 + 单项目单端关，其他端照常开启", () => {
    const root = "/tmp/repo-a";
    expect(effectiveSwitch(db, root, "antigravity")).toEqual({ enabled: false, source: "default" });

    setClientGlobal(db, "antigravity", true);
    setClientGlobal(db, "claude-code", true);
    setClientGlobal(db, "codex", false);

    expect(effectiveSwitch(db, root, "antigravity")).toEqual({ enabled: true, source: "global" });
    expect(effectiveSwitch(db, root, "claude-code")).toEqual({ enabled: true, source: "global" });
    expect(effectiveSwitch(db, root, "codex")).toEqual({ enabled: false, source: "global" });

    // 单项目关闭 antigravity，不影响 claude-code；并显式开启 codex
    setProjectSwitch(db, root, "antigravity", "disabled");
    setProjectSwitch(db, root, "codex", "enabled");

    expect(effectiveSwitch(db, root, "antigravity")).toEqual({ enabled: false, source: "project" });
    expect(effectiveSwitch(db, root, "claude-code")).toEqual({ enabled: true, source: "global" });
    expect(effectiveSwitch(db, root, "codex")).toEqual({ enabled: true, source: "project" });

    // 清除项目覆盖回到继承全局
    clearProjectSwitch(db, root, "antigravity");
    expect(effectiveSwitch(db, root, "antigravity")).toEqual({ enabled: true, source: "global" });
  });

  test("待办版本号合并：完成旧版本时不删除更新版本的待办", () => {
    const s = touchSession(db, { client: "codex", root: "/tmp/p", sessionId: "s1", transcriptPath: "/tmp/t.jsonl" });
    const j1 = registerJob(db, s.session_key, { seenBytes: 100 })!;
    expect(j1.version).toBe(1);
    expect(isPending(j1)).toBe(true);

    // 后台处理 v1 期间来了新触发 v2
    const j2 = registerJob(db, s.session_key, { seenBytes: 250 })!;
    expect(j2.version).toBe(2);

    // 完成 v1：保留待办，仅推进 done_version=1
    finishJob(db, s.session_key, 1);
    const after1 = getJob(db, s.session_key);
    expect(after1).not.toBeNull();
    expect(after1!.version).toBe(2);
    expect(after1!.done_version).toBe(1);
    expect(isPending(after1)).toBe(true);
    expect(pendingJobs(db).length).toBe(1);

    // 完成 v2：单调推进 done_version=2（不删行），后续新入队版本从 3 递增，绝不重回 1
    finishJob(db, s.session_key, 2);
    const after2 = getJob(db, s.session_key);
    expect(after2).not.toBeNull();
    expect(after2!.version).toBe(2);
    expect(after2!.done_version).toBe(2);
    expect(isPending(after2)).toBe(false);
    expect(pendingJobs(db).length).toBe(0);

    const j3 = registerJob(db, s.session_key, { seenBytes: 400 })!;
    expect(j3.version).toBe(3);
    expect(j3.done_version).toBe(2);
    expect(isPending(j3)).toBe(true);

    // 即使轮一仍在挂起（未 finish），轮二显式传入 clue: null 也必须立刻清掉旧 clue，绝不跨轮继承
    const sClue = touchSession(db, { client: "claude-code", root: "/tmp/p", sessionId: "s-clue", transcriptPath: "/tmp/c.jsonl" });
    const c1 = registerJob(db, sClue.session_key, { clue: "上轮兜底末句", seenBytes: 120, expectedGen: 0 })!;
    expect(c1.clue).toBe("上轮兜底末句");
    const cKeep = registerJob(db, sClue.session_key, { expectedGen: 0 })!; // 未传 clue 且同轮仍挂起 -> 沿用
    expect(cKeep.clue).toBe("上轮兜底末句");
    const cClear = registerJob(db, sClue.session_key, { clue: null, seenBytes: 240, expectedGen: 0 })!; // 显式传 null -> 立刻清空
    expect(cClear.clue).toBeNull();
    // 过期的 expectedGen 入队必须被拒绝且不改写现有待办
    expect(registerJob(db, sClue.session_key, { clue: "过期旧句", expectedGen: 99 })).toBeNull();
    expect(getJob(db, sClue.session_key)?.clue).toBeNull();
    finishJob(db, sClue.session_key, cClear.version);
    const cNext = registerJob(db, sClue.session_key, { clue: null, seenBytes: 300, expectedGen: 0 })!;
    expect(cNext.clue).toBeNull();
  });

  test("收件箱按会话先筛选再 LIMIT：超过全局窗口的手动检查记录仍可查到", () => {
    upsertObservation(db, {
      id: "obs-old-manual",
      session_key: "codex|/tmp/p|s-target#manual:deadbeef",
      status: "confirmed",
      category: "claimConflict",
      subject: "s",
      headline: "历史手动提醒",
      explanation: "e",
      impact: "i",
      evidence_json: "[]",
      fingerprint: "fp-man",
      progress_order: 2,
      confirm_tries: 0,
      created_at: 1000,
      shown_at: null,
    });
    for (let i = 0; i < 35; i++) {
      upsertObservation(db, {
        id: `obs-noise-${i}`,
        session_key: `codex|/tmp/p|other-${i}`,
        status: "shown",
        category: "execution",
        subject: "n",
        headline: `无关提醒 ${i}`,
        explanation: "e",
        impact: "i",
        evidence_json: "[]",
        fingerprint: `fp-${i}`,
        progress_order: 2,
        confirm_tries: 0,
        created_at: 2000 + i,
        shown_at: 2000 + i,
      });
    }
    const found = listObservations(db, { sessionId: "s-target", statuses: ["confirmed", "shown"], limit: 30 });
    expect(found.map(r => r.id)).toEqual(["obs-old-manual"]);
  });

  test("并发游标单调推进、file_gen 重置作废旧提醒与按项目隔离查找会话", () => {
    const sA = touchSession(db, { client: "codex", root: "/tmp/proj-a", sessionId: "same-id", transcriptPath: "/tmp/a.jsonl" });
    const sB = touchSession(db, { client: "codex", root: "/tmp/proj-b", sessionId: "same-id", transcriptPath: "/tmp/b.jsonl" });

    expect(findSession(db, "codex", "same-id", "/tmp/proj-a")?.session_key).toBe(sA.session_key);
    expect(findSession(db, "codex", "same-id", "/tmp/proj-b")?.session_key).toBe(sB.session_key);

    // 较新进度写入后再收到过期游标：不得倒退
    setProgress(db, sA.session_key, { cursor: 500, cursorLines: 12, latestOrder: 12, expectedGen: 0 });
    setProgress(db, sA.session_key, { cursor: 200, cursorLines: 5, latestOrder: 5, expectedGen: 0 });
    const row = getSession(db, sA.session_key)!;
    expect(row.cursor).toBe(500);
    expect(row.cursor_lines).toBe(12);
    expect(row.latest_order).toBe(12);

    // 写入旧代次 confirmed 提醒后，记录截断重置必须递增 file_gen、重置 last_observe_order 并作废旧提醒
    updateObserveMeta(db, sA.session_key, { lastObserveOrder: 12 });
    upsertObservation(db, {
      id: "obs-old-gen",
      session_key: sA.session_key,
      status: "confirmed",
      category: "execution",
      subject: "s",
      headline: "h",
      explanation: "e",
      impact: "i",
      evidence_json: "[]",
      fingerprint: "fp",
      progress_order: 12,
      confirm_tries: 0,
      created_at: Date.now(),
      shown_at: null,
    });
    setProgress(db, sA.session_key, { cursor: 80, cursorLines: 2, latestOrder: 2, reset: true, expectedGen: 0 });
    const afterReset = getSession(db, sA.session_key)!;
    expect(afterReset.file_gen).toBe(1);
    expect(afterReset.last_observe_order).toBeNull();
    expect(getObservation(db, "obs-old-gen")?.status).toBe("withdrawn");

    // 来自旧代次（expectedGen=0）的延迟游标写入不得污染新代次（file_gen=1）
    setProgress(db, sA.session_key, { cursor: 999, cursorLines: 50, latestOrder: 50, expectedGen: 0 });
    expect(getSession(db, sA.session_key)!.cursor).toBe(80);

    // 替换 transcript_path 为新文件同样递增 file_gen 并重置游标
    const replaced = touchSession(db, { client: "codex", root: "/tmp/proj-a", sessionId: "same-id", transcriptPath: "/tmp/a2.jsonl" });
    expect(replaced.file_gen).toBe(2);
    expect(replaced.cursor).toBe(0);
    expect(replaced.latest_order).toBe(0);
  });

  test("全局租约互斥、过期接管与续租校验", () => {
    const t0 = 1_000_000;
    const tok1 = acquireLease(db, 60_000, t0);
    expect(tok1).not.toBeNull();
    expect(acquireLease(db, 60_000, t0 + 10_000)).toBeNull();
    expect(renewLease(db, tok1!, 60_000, t0 + 30_000)).toBe(true);

    // 过期后可被新 worker 接管，旧 token 续租失败
    const tok2 = acquireLease(db, 60_000, t0 + 91_000);
    expect(tok2).not.toBeNull();
    expect(leaseToken(db)).toBe(tok2);
    expect(renewLease(db, tok1!, 60_000, t0 + 92_000)).toBe(false);

    releaseLease(db, tok2!);
    expect(leaseToken(db)).toBeNull();
  });

  test("嵌套事务回滚、审计计数与诊断 200 条滚动上限", () => {
    tx(db, () => {
      setClientGlobal(db, "codex", true);
      expect(() =>
        tx(db, () => {
          setClientGlobal(db, "claude-code", true);
          throw new Error("boom");
        }),
      ).toThrow();
    });
    expect(effectiveSwitch(db, "/tmp/x", "codex").enabled).toBe(true);
    expect(effectiveSwitch(db, "/tmp/x", "claude-code").enabled).toBe(false);

    recordCheck(db, {
      sessionKey: "codex|/tmp/x|s1",
      stage: "observe",
      protocol: "openai-responses",
      model: "gpt-5.4-mini",
      outcome: "ok",
      durationMs: 500,
    });
    expect(countChecksSince(db, Date.now() - 10_000)).toBe(1);

    for (let i = 0; i < 210; i++) addDiagnostic(db, "test", `msg-${i}`);
    const list = recentDiagnostics(db, 250);
    expect(list.length).toBe(200);
    expect(list[0]!.message).toBe("msg-209");
  });
});
