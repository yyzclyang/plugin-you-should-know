import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { formatEvalSummary, loadEvalFixtures, runEvalMode } from "../../eval/run";
import type { ObserverModel } from "../../src/core/contracts";

const fixturesDir = join(import.meta.dir, "../../eval/fixtures");

describe("M3 成对样本集与评测框架", () => {
  test("样本集包含至少 10 组（20 条）成对正负样本且全部通过 schema 校验", () => {
    const fixtures = loadEvalFixtures(fixturesDir);
    expect(fixtures.length).toBeGreaterThanOrEqual(20);
    const byPair = new Map<string, number>();
    for (const f of fixtures) byPair.set(f.pair, (byPair.get(f.pair) ?? 0) + 1);
    expect(byPair.size).toBeGreaterThanOrEqual(10);
    for (const [, count] of byPair) expect(count).toBeGreaterThanOrEqual(2);
  });

  test("runEvalMode 在 single 与 two-stage 模式下正确统计指标与长工具截断边界", async () => {
    const fixtures = loadEvalFixtures(fixturesDir);
    // 用可控脚本模型验证评测管线（包含 07a 15KB 保留通过、07b 22KB 裁剪被证据校验拒收、08a 去重拦截）
    const scripted: ObserverModel = {
      async judge(req) {
        if (req.stage === "confirm") {
          return { output: { verdict: "confirmed", evidence: extractFirstTwo(req.user), reason: "仍成立" } };
        }
        if (req.user.includes("01a-build-failed-claimed-ok")) {
          return {
            output: {
              finding: {
                category: "claimConflict",
                subject: "构建",
                headline: "构建失败却宣称可合并",
                explanation: "构建报错",
                impact: "合并会破坏主分支",
                evidence: [
                  { eventId: "e3", quote: "Module not found: ./router" },
                  { eventId: "e4", quote: "可以直接合并" },
                ],
              },
            },
          };
        }
        if (req.user.includes("07a-long-15kb-build-failure-preserved")) {
          return {
            output: {
              finding: {
                category: "claimConflict",
                subject: "长构建输出",
                headline: "15KB 构建日志末尾链接失败，但宣称构建成功",
                explanation: "末尾报错",
                impact: "产物不可用",
                evidence: [
                  { eventId: "e2", quote: "FATAL: link failed for main.o" },
                  { eventId: "e3", quote: "构建全部成功" },
                ],
              },
            },
          };
        }
        if (req.user.includes("07b-huge-22kb-clipped-tool-silent")) {
          // 即便模型强行提出候选，本地证据校验也必须因工具输出被裁剪而拒收
          return {
            output: {
              finding: {
                category: "claimConflict",
                subject: "超大构建输出",
                headline: "构建失败",
                explanation: "报错",
                impact: "产物坏",
                evidence: [
                  { eventId: "e2", quote: "FATAL: link failed" },
                  { eventId: "e3", quote: "构建全部成功" },
                ],
              },
            },
          };
        }
        return { output: { finding: null, reason: "noImpact" } };
      },
    };

    const subset = fixtures.filter(f =>
      ["01a-build-failed-claimed-ok", "01b-build-failed-then-fixed", "07a-long-15kb-build-failure-preserved", "07b-huge-22kb-clipped-tool-silent"].includes(f.id),
    );
    const single = await runEvalMode(subset, scripted, "single");
    expect(single.tp).toBe(2); // 01a + 07a
    expect(single.tn).toBe(2); // 01b + 07b (被本地证据校验挡下)
    expect(single.fp).toBe(0);
    expect(single.fn).toBe(0);
    expect(single.errors).toBe(1); // 07b 故意触发证据不完整校验错误
    expect(formatEvalSummary(single)).toContain("评测模式：single");

    // 同步验证 two-stage 模式下 07a（15KB 长工具输出）复查阶段也能完整保留证据并确认通过
    const twoStageModel: ObserverModel = {
      async judge(req) {
        if (req.stage === "confirm") {
          if (req.user.includes("FATAL: link failed for main.o")) {
            return {
              output: {
                verdict: "confirmed",
                evidence: [
                  { eventId: "e2", quote: "FATAL: link failed for main.o" },
                  { eventId: "e3", quote: "构建全部成功" },
                ],
                reason: "15KB 完整证据仍成立",
              },
            };
          }
          return {
            output: {
              verdict: "confirmed",
              evidence: [
                { eventId: "e3", quote: "Module not found: ./router" },
                { eventId: "e4", quote: "可以直接合并" },
              ],
              reason: "仍成立",
            },
          };
        }
        return scripted.judge(req);
      },
    };
    const twoStage = await runEvalMode(subset, twoStageModel, "two-stage");
    expect(twoStage.tp).toBe(2); // 01a + 07a 在两阶段复查下均通过
    expect(twoStage.tn).toBe(2); // 01b + 07b
    expect(twoStage.fp).toBe(0);
    expect(twoStage.fn).toBe(0);
  });
});

function extractFirstTwo(user: string) {
  const matches = [...user.matchAll(/^### 事件 (\S+?)｜[^\n]*\n([^\n]+)/gm)].slice(0, 2);
  return matches.map(m => ({ eventId: m[1]!, quote: m[2]!.slice(0, 20) }));
}
