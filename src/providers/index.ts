import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { APICallError, generateText } from "ai";
import { allowedEndpoint, YskError, type ModelConfig } from "../config";
import type { ModelRequest, ModelResponse, ObserverModel } from "../core/contracts";
import { parseModelText } from "./output";

export const maxRequestBytes = 48 * 1024;

function bodyByteLength(body: RequestInit["body"]): number {
  if (body == null) return 0;
  if (typeof body === "string") return Buffer.byteLength(body, "utf8");
  if (body instanceof Uint8Array) return body.byteLength;
  if (body instanceof ArrayBuffer) return body.byteLength;
  if (ArrayBuffer.isView(body)) return body.byteLength;
  return 0;
}

// 统一封装 fetch：拒绝任何 HTTP 重定向（防 307/308 携带会话正文或认证头外泄），并对实际序列化请求体强制执行 48 KiB 上限
function createGuardedFetch(stageRef: { current: string }, baseFetch: typeof fetch = globalThis.fetch): typeof fetch {
  return (async (input: string | Request | URL, init?: RequestInit) => {
    const bodyBytes = bodyByteLength(init?.body);
    if (bodyBytes > maxRequestBytes) {
      throw new YskError("oversize", `序列化请求体 ${bodyBytes} 字节超过 48 KiB 上限（${stageRef.current}）`);
    }
    const nextInit: RequestInit = { ...init, redirect: "error" };
    return await baseFetch(input, nextInit);
  }) as typeof fetch;
}

function buildLanguageModel(config: ModelConfig, customFetch: typeof fetch) {
  const baseURL = config.baseUrl.replace(/\/+$/, "");
  switch (config.protocol) {
    case "openai-chat": {
      const provider = createOpenAICompatible({
        name: "ysk",
        baseURL,
        apiKey: config.apiKey,
        fetch: customFetch,
      });
      return provider.chatModel(config.model);
    }
    case "openai-responses": {
      const provider = createOpenAI({
        baseURL,
        apiKey: config.apiKey,
        fetch: customFetch,
      });
      return provider.responses(config.model);
    }
    case "anthropic-messages": {
      // 显式只传 authToken 或 apiKey 之一，避免 @ai-sdk/anthropic 回退加载 ANTHROPIC_API_KEY 环境变量
      const provider = createAnthropic({
        baseURL,
        ...(config.authStyle === "bearer" ? { authToken: config.apiKey } : { apiKey: config.apiKey }),
        fetch: customFetch,
      });
      return provider.languageModel(config.model);
    }
  }
}

export function createProvider(config: ModelConfig, opts: { fetch?: typeof fetch } = {}): ObserverModel {
  if (!config.apiKey) throw new YskError("config", "模型配置缺少 API 密钥");
  if (!allowedEndpoint(config.baseUrl)) throw new YskError("config", "接口地址必须是 HTTPS 或本机回环地址");

  const stageRef = { current: "observe" };
  const languageModel = buildLanguageModel(config, createGuardedFetch(stageRef, opts.fetch));

  return {
    async judge(request: ModelRequest): Promise<ModelResponse> {
      stageRef.current = request.stage;
      const approxBytes = Buffer.byteLength(request.system) + Buffer.byteLength(request.user);
      if (approxBytes > maxRequestBytes) {
        throw new YskError("oversize", `请求 ${approxBytes} 字节超过 48 KiB 上限（${request.stage}）`);
      }

      const timeoutMs = request.timeoutMs || config.timeoutMs;
      const providerOptions =
        config.protocol === "openai-responses"
          ? {
              openai: {
                store: false,
                ...(config.reasoningEffort ? { reasoningEffort: config.reasoningEffort } : {}),
              },
            }
          : undefined;

      try {
        const res = await generateText({
          model: languageModel,
          system: request.system,
          prompt: request.user,
          maxOutputTokens: request.maxOutputTokens,
          ...(config.temperature !== undefined ? { temperature: config.temperature } : {}),
          ...(providerOptions ? { providerOptions } : {}),
          maxRetries: 0,
          abortSignal: AbortSignal.timeout(timeoutMs),
        });

        const output = parseModelText(res.text, request.stage);
        return {
          output,
          usage: {
            inputTokens: res.usage?.inputTokens,
            outputTokens: res.usage?.outputTokens,
            cachedTokens: res.usage?.inputTokenDetails?.cacheReadTokens,
          },
        };
      } catch (error) {
        if (error instanceof YskError) throw error;
        const cause = (error as { cause?: unknown })?.cause;
        if (cause instanceof YskError) throw cause;
        throw classifyError(error, request.stage);
      }
    },
  };
}

function classifyError(error: unknown, stage: string): YskError {
  if (APICallError.isInstance(error)) {
    const status = error.statusCode;
    if (status === 401 || status === 403) return new YskError("auth", `模型认证失败（HTTP ${status}，${stage}）`);
    if (status === 429) return new YskError("limit", `模型服务触发限流（HTTP 429，${stage}）`);
    if (status === 408 || (status !== undefined && status >= 500)) {
      return new YskError("network", `模型服务暂不可用（HTTP ${status}，${stage}）`);
    }
    if (status !== undefined && status >= 400) {
      return new YskError("config", `模型请求参数被拒绝（HTTP ${status}，${stage}）`);
    }
    return new YskError("network", `模型接口调用失败（${stage}）：${error.message.slice(0, 120)}`);
  }

  const name = error instanceof Error ? error.name : "";
  const msg = error instanceof Error ? error.message : String(error);
  if (/redirect/i.test(msg)) {
    return new YskError("network", `模型接口触发重定向，已拒绝转发（${stage}）`);
  }
  if (/Timeout|Abort/i.test(name) || /aborted|timed out/i.test(msg)) {
    return new YskError("timeout", `模型请求超时（${stage}）`);
  }
  return new YskError("network", `模型请求未完成（${stage}）：${name || "网络错误"}`);
}
