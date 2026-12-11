import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { YskError, type ModelConfig } from "../../src/config";
import { createProvider } from "../../src/providers";
import { parseModelText } from "../../src/providers/output";

const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]) {
    savedEnv[k] = process.env[k];
  }
  // 注入干扰环境变量，验证凭据严格只读配置文件、绝不回退或混发环境变量凭据
  process.env.OPENAI_API_KEY = "sk-env-openai-must-ignore";
  process.env.ANTHROPIC_API_KEY = "sk-env-anthropic-must-ignore";
  process.env.ANTHROPIC_AUTH_TOKEN = "sk-env-bearer-must-ignore";
});

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

function captureFetch(handler: (url: string, headers: Headers, body: any) => Response | Promise<Response>): typeof fetch {
  return (async (input: string | Request | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const bodyText = req.body ? await req.text() : "";
    const parsed = bodyText ? JSON.parse(bodyText) : null;
    return handler(req.url, req.headers, parsed);
  }) as typeof fetch;
}

describe("Vercel AI SDK 三协议 Provider", () => {
  test("openai-chat：走 /chat/completions，仅发配置文件 Bearer 密钥，默认不硬编码 temperature", async () => {
    let seen: { url: string; auth: string | null; body: any } | null = null;
    const cfg: ModelConfig = {
      protocol: "openai-chat",
      baseUrl: "https://gateway.example.com/v1",
      model: "qwen3-coder",
      apiKey: "sk-cfg-chat-key",
      authStyle: "auto",
      timeoutMs: 5000,
    };
    const model = createProvider(cfg, {
      fetch: captureFetch((url, headers, body) => {
        seen = { url, auth: headers.get("authorization"), body };
        return new Response(
          JSON.stringify({
            id: "cmpl-1",
            object: "chat.completion",
            created: 1,
            model: "qwen3-coder",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: '这是判断结果：\n```json\n{"finding": null, "reason": "noImpact"}\n```' },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 42, completion_tokens: 8, total_tokens: 50 },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }),
    });

    const res = await model.judge({ stage: "observe", system: "sys", user: "usr", maxOutputTokens: 512, timeoutMs: 5000 });
    expect(seen!.url).toBe("https://gateway.example.com/v1/chat/completions");
    expect(seen!.auth).toBe("Bearer sk-cfg-chat-key");
    expect(seen!.body.temperature).toBeUndefined();
    expect(res.output).toEqual({ finding: null, reason: "noImpact" });
    expect(res.usage?.inputTokens).toBe(42);
  });

  test("openai-responses：走 /responses，带 store: false 与配置文件 Bearer 密钥", async () => {
    let seen: { url: string; auth: string | null; body: any } | null = null;
    const cfg: ModelConfig = {
      protocol: "openai-responses",
      baseUrl: "https://openai.example.com/v1",
      model: "gpt-5.4-mini",
      apiKey: "sk-cfg-resp-key",
      authStyle: "auto",
      timeoutMs: 5000,
      reasoningEffort: "low",
    };
    const model = createProvider(cfg, {
      fetch: captureFetch((url, headers, body) => {
        seen = { url, auth: headers.get("authorization"), body };
        return new Response(
          JSON.stringify({
            id: "resp_1",
            object: "response",
            created_at: 1,
            status: "completed",
            model: "gpt-5.4-mini",
            output: [
              {
                id: "msg_1",
                type: "message",
                role: "assistant",
                status: "completed",
                content: [{ type: "output_text", text: '{"finding": null, "reason": "noRelevance"}', annotations: [] }],
              },
            ],
            usage: { input_tokens: 80, output_tokens: 12, total_tokens: 92 },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }),
    });

    const res = await model.judge({ stage: "observe", system: "sys", user: "usr", maxOutputTokens: 512, timeoutMs: 5000 });
    expect(seen!.url).toBe("https://openai.example.com/v1/responses");
    expect(seen!.auth).toBe("Bearer sk-cfg-resp-key");
    expect(seen!.body.store).toBe(false);
    expect(res.output).toEqual({ finding: null, reason: "noRelevance" });
  });

  test("anthropic-messages（x-api-key）：仅发 x-api-key，不发 Authorization，不读环境变量", async () => {
    let seen: { url: string; apiKey: string | null; auth: string | null } | null = null;
    const cfg: ModelConfig = {
      protocol: "anthropic-messages",
      baseUrl: "https://anthropic.example.com/v1",
      model: "claude-sonnet-4-5",
      apiKey: "sk-cfg-ant-key",
      authStyle: "x-api-key",
      timeoutMs: 5000,
    };
    const model = createProvider(cfg, {
      fetch: captureFetch((url, headers) => {
        seen = { url, apiKey: headers.get("x-api-key"), auth: headers.get("authorization") };
        return new Response(
          JSON.stringify({
            id: "msg_1",
            type: "message",
            role: "assistant",
            model: "claude-sonnet-4-5",
            content: [{ type: "text", text: '{"finding": null, "reason": "userAware"}' }],
            stop_reason: "end_turn",
            usage: { input_tokens: 60, output_tokens: 10 },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }),
    });

    const res = await model.judge({ stage: "observe", system: "sys", user: "usr", maxOutputTokens: 512, timeoutMs: 5000 });
    expect(seen!.url).toBe("https://anthropic.example.com/v1/messages");
    expect(seen!.apiKey).toBe("sk-cfg-ant-key");
    expect(seen!.auth).toBeNull();
    expect(res.output).toEqual({ finding: null, reason: "userAware" });
  });

  test("anthropic-messages（bearer）：使用 SDK 原生 authToken，仅发 Authorization 不混发 x-api-key", async () => {
    let seen: { url: string; apiKey: string | null; auth: string | null } | null = null;
    const cfg: ModelConfig = {
      protocol: "anthropic-messages",
      baseUrl: "https://proxy.example.com/v1",
      model: "claude-sonnet-4-5",
      apiKey: "sk-cfg-bearer-tok",
      authStyle: "bearer",
      timeoutMs: 5000,
    };
    const model = createProvider(cfg, {
      fetch: captureFetch((url, headers) => {
        seen = { url, apiKey: headers.get("x-api-key"), auth: headers.get("authorization") };
        return new Response(
          JSON.stringify({
            id: "msg_2",
            type: "message",
            role: "assistant",
            model: "claude-sonnet-4-5",
            content: [{ type: "text", text: '{"finding": null, "reason": "noImpact"}' }],
            stop_reason: "end_turn",
            usage: { input_tokens: 55, output_tokens: 9 },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }),
    });

    await model.judge({ stage: "observe", system: "sys", user: "usr", maxOutputTokens: 512, timeoutMs: 5000 });
    expect(seen!.url).toBe("https://proxy.example.com/v1/messages");
    expect(seen!.auth).toBe("Bearer sk-cfg-bearer-tok");
    expect(seen!.apiKey).toBeNull(); // 即使环境里有 ANTHROPIC_API_KEY 也绝不混发
  });

  test("错误分类：401/429/500/400、超 48 KiB 与 JSON 提取", async () => {
    const cfg: ModelConfig = {
      protocol: "openai-chat",
      baseUrl: "https://api.example.com/v1",
      model: "m",
      apiKey: "k",
      authStyle: "auto",
      timeoutMs: 5000,
    };
    const expectKind = async (status: number, kind: YskError["kind"]) => {
      const m = createProvider(cfg, {
        fetch: captureFetch(() => new Response('{"error":"fail"}', { status, headers: { "content-type": "application/json" } })),
      });
      try {
        await m.judge({ stage: "observe", system: "s", user: "u", maxOutputTokens: 64, timeoutMs: 5000 });
        throw new Error("should throw");
      } catch (e) {
        expect(e).toBeInstanceOf(YskError);
        expect((e as YskError).kind).toBe(kind);
      }
    };
    await expectKind(401, "auth");
    await expectKind(429, "limit");
    await expectKind(503, "network");
    await expectKind(400, "config");

    // 超过 48 KiB 不发请求
    const oversizeModel = createProvider(cfg, {
      fetch: captureFetch(() => {
        throw new Error("should not fetch");
      }),
    });
    await expect(
      oversizeModel.judge({ stage: "observe", system: "s", user: "a".repeat(50_000), maxOutputTokens: 64, timeoutMs: 5000 }),
    ).rejects.toMatchObject({ kind: "oversize" });

    // 容错提取带前后说明文字的 JSON
    expect(parseModelText('说明：{"finding":null,"reason":"noImpact"} 以上。', "observe")).toEqual({
      finding: null,
      reason: "noImpact",
    });
    expect(() => parseModelText("不是JSON", "observe")).toThrow(YskError);

    // 底层 fetch 强制 redirect: "error"，拒绝 307/308 重定向外泄请求体或认证头
    let seenRedirect: RequestInit["redirect"] | undefined;
    const redirectProbe = createProvider(cfg, {
      fetch: (async (_input: string | Request | URL, init?: RequestInit) => {
        seenRedirect = init?.redirect;
        throw new TypeError("redirect mode is set to error");
      }) as unknown as typeof fetch,
    });
    await expect(
      redirectProbe.judge({ stage: "observe", system: "s", user: "u", maxOutputTokens: 64, timeoutMs: 5000 }),
    ).rejects.toMatchObject({ kind: "network", message: expect.stringContaining("重定向") });
    expect(seenRedirect).toBe("error");

    // 原始文本低于 48 KiB 但经 JSON 序列化转义后超过 48 KiB 时也必须按 oversize 拦截且不发出请求
    let wireCalled = false;
    const wireOversize = createProvider(cfg, {
      fetch: (async () => {
        wireCalled = true;
        return new Response("{}");
      }) as unknown as typeof fetch,
    });
    await expect(
      wireOversize.judge({ stage: "observe", system: "s", user: '"'.repeat(40_000), maxOutputTokens: 64, timeoutMs: 5000 }),
    ).rejects.toMatchObject({ kind: "oversize" });
    expect(wireCalled).toBe(false);
  });
});
