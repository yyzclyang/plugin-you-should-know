import { YskError } from "../config";

// 从模型回复原文提取 JSON：先剥 Markdown 代码围栏，若前后有少量解释文字则平衡括号提取首个 JSON 对象
export function parseModelText(text: string, stage: string): unknown {
  const trimmed = text.trim();
  const fenced = trimmed.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  try {
    return JSON.parse(fenced);
  } catch {
    /* 尝试提取首个平衡 JSON 对象 */
  }

  const candidate = extractFirstJsonObject(fenced);
  if (candidate !== null) {
    try {
      return JSON.parse(candidate);
    } catch {
      /* 继续报错 */
    }
  }
  throw new YskError("invalid", `模型输出不是合法 JSON（${stage}）`);
}

function extractFirstJsonObject(text: string): string | null {
  const start = text.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}
