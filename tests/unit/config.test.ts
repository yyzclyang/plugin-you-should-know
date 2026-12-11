import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseClient, parseProtocol } from "../../src/cli";
import {
  defaultObserverConfig,
  maskSecret,
  normalizeRoot,
  resolveConfig,
  setGlobalModel,
  setGlobalObserver,
  setProjectModel,
  setProjectObserver,
  unsetProjectModel,
  YskError,
} from "../../src/config";

let dir: string;
let projA: string;
let projB: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ysk-cfg-"));
  projA = mkdtempSync(join(tmpdir(), "ysk-projA-"));
  projB = mkdtempSync(join(tmpdir(), "ysk-projB-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(projA, { recursive: true, force: true });
  rmSync(projB, { recursive: true, force: true });
});

describe("配置层级与权限", () => {
  test("未配置时返回空模型与默认观察参数", () => {
    const res = resolveConfig(projA, dir);
    expect(res.model).toBeNull();
    expect(res.modelSource).toBeNull();
    expect(res.observer).toEqual(defaultObserverConfig);
    expect(res.observerSource).toBe("default");
  });

  test("全局配置生效且配置文件权限为 0600", () => {
    setGlobalModel(
      {
        protocol: "openai-responses",
        baseUrl: "https://api.example.com/v1",
        model: "gpt-5.4-mini",
        apiKey: "sk-global-secret-1234",
      },
      dir,
    );
    expect(statSync(join(dir, "config.json")).mode & 0o777).toBe(0o600);
    const res = resolveConfig(projA, dir);
    expect(res.modelSource).toBe("global");
    expect(res.model?.protocol).toBe("openai-responses");
    expect(res.model?.authStyle).toBe("auto");
    expect(res.model?.timeoutMs).toBe(15_000);
  });

  test("项目级模型按整组覆盖全局，其他项目不受影响，unset 后回退全局", () => {
    setGlobalModel(
      {
        protocol: "openai-responses",
        baseUrl: "https://global.example.com/v1",
        model: "global-model",
        apiKey: "sk-global-key",
        reasoningEffort: "low",
      },
      dir,
    );
    setProjectModel(
      projA,
      {
        protocol: "anthropic-messages",
        baseUrl: "http://127.0.0.1:8080/v1",
        model: "local-claude",
        apiKey: "sk-local-key",
        authStyle: "bearer",
      },
      dir,
    );
    expect(statSync(join(dir, "projects.json")).mode & 0o777).toBe(0o600);

    const a = resolveConfig(projA, dir);
    expect(a.modelSource).toBe("project");
    expect(a.model?.protocol).toBe("anthropic-messages");
    expect(a.model?.reasoningEffort).toBeUndefined(); // 整组覆盖，不继承全局 reasoningEffort

    const b = resolveConfig(projB, dir);
    expect(b.modelSource).toBe("global");
    expect(b.model?.model).toBe("global-model");

    expect(unsetProjectModel(projA, dir)).toBe(true);
    expect(unsetProjectModel(projA, dir)).toBe(false);
    const aAfter = resolveConfig(projA, dir);
    expect(aAfter.modelSource).toBe("global");
    expect(aAfter.model?.model).toBe("global-model");
  });

  test("观察参数支持按字段局部覆盖", () => {
    setGlobalObserver({ language: "zh-CN", waitMs: 5000 }, dir);
    setProjectObserver(projA, { confirmMode: "two-stage" }, dir);

    const a = resolveConfig(projA, dir);
    expect(a.observerSource).toBe("project");
    expect(a.observer.language).toBe("zh-CN");
    expect(a.observer.waitMs).toBe(5000);
    expect(a.observer.confirmMode).toBe("two-stage");

    const b = resolveConfig(projB, dir);
    expect(b.observerSource).toBe("global");
    expect(b.observer.confirmMode).toBe("single");
  });

  test("非法地址、空密钥或超限 waitMs 拒绝保存", () => {
    expect(() =>
      setGlobalModel(
        { protocol: "openai-chat", baseUrl: "http://remote.example.com/v1", model: "m", apiKey: "k" },
        dir,
      ),
    ).toThrow(YskError);
    expect(() =>
      setGlobalModel({ protocol: "openai-chat", baseUrl: "https://ok.example.com/v1", model: "m", apiKey: "" }, dir),
    ).toThrow(YskError);
    expect(() => setGlobalObserver({ waitMs: 20_000 }, dir)).toThrow(YskError);
  });

  test("maskSecret 隐藏明文密钥", () => {
    expect(maskSecret("sk-ant-1234567890abcd")).toBe("sk-a***cd");
    expect(maskSecret("short")).toBe("***");
    expect(maskSecret("")).toBe("(未设置)");
  });

  test("命令行简写（c/r/m 与 agy）仅在 CLI 解析时归一化为规范全称", () => {
    expect(parseProtocol("c")).toBe("openai-chat");
    expect(parseProtocol("r")).toBe("openai-responses");
    expect(parseProtocol("m")).toBe("anthropic-messages");
    expect(parseProtocol("C")).toBe("openai-chat");
    expect(parseProtocol("openai-responses")).toBe("openai-responses");
    expect(() => parseProtocol("unknown")).toThrow(YskError);

    expect(parseClient("agy")).toBe("antigravity");
    expect(parseClient("AGY")).toBe("antigravity");
    expect(parseClient("antigravity")).toBe("antigravity");
    expect(parseClient("claude")).toBe("claude-code");
    expect(parseClient("cc")).toBe("claude-code");
    expect(parseClient("CC")).toBe("claude-code");
    expect(parseClient("claude-code")).toBe("claude-code");
    expect(parseClient("codex")).toBe("codex");
    expect(() => parseClient("other")).toThrow(YskError);
  });

  test("Git 仓库子目录与根目录归一为同一项目身份，共享项目级覆盖配置", () => {
    const repo = join(dir, "my-repo");
    const sub = join(repo, "packages", "web");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(sub, { recursive: true });

    expect(normalizeRoot(sub)).toBe(normalizeRoot(repo));
    setProjectModel(
      repo,
      { protocol: "openai-responses", baseUrl: "https://repo.example.com/v1", model: "repo-m", apiKey: "sk-repo" },
      dir,
    );
    const fromSub = resolveConfig(sub, dir);
    expect(fromSub.modelSource).toBe("project");
    expect(fromSub.model?.model).toBe("repo-m");
  });
});
