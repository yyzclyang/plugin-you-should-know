# 多端运行时架构、三协议接入与 CLI 集成设计

状态：已定稿。本设计承接 [独立观察者产品边界、判断标准与投递契约设计](0001-observer-product-and-delivery-contract.md) 与 [三端投递能力探针验证计划与实测矩阵](../plans/0001-multi-cli-delivery-probe-plan.md)，确定首版在 macOS 上支持 **Antigravity CLI**、**Claude Code** 和 **Codex** 的完整运行时架构、三协议模型调用、配置层级、三端适配、本地状态与 CLI 规格。对应分阶段研发计划见 [多端运行时研发、样本评测与三端验收计划](../plans/0002-multi-cli-runtime-eval-and-e2e-plan.md)。

## 1. 技术选型与单二进制架构

### 1.1 运行时与核心依赖

| 层级 | 选型 | 理由 |
| --- | --- | --- |
| 语言与运行时 | **TypeScript + Bun**（已验 `1.4.5`） | 原生内置 `bun:sqlite`、`Bun.TOML` 与 `Bun.build --compile` 单二进制打包，彻底消除非交互 Hook 下 `nvm`/`fnm` 导致 `PATH` 丢失的问题。编译时显式关闭 `autoloadDotenv` 与 `autoloadBunfig`。 |
| 协议 SDK | **Vercel AI SDK**（`ai` + `@ai-sdk/openai-compatible` + `@ai-sdk/openai` + `@ai-sdk/anthropic`） | 统一的 `generateText` 调用面、标准 `usage` 与 `APICallError` 错误体系一次覆盖三种协议，后续扩接 `@ai-sdk/google` 等协议零调用层改动；统一走 `generateText` + 本地 JSON 解析（不依赖 `generateObject` 服务端 schema 约束，兼容各类第三方网关）。 |
| 结构化校验 | **Zod** | 统一校验配置文件、Hook 载荷与模型 JSON 输出，校验失败按 `invalid` 静默 fail-open。 |

### 1.2 单二进制三模式（`ysk`）

所有逻辑编译为同一个可执行文件 `ysk`，通过首个子命令区分三种运行模式（**仅第一种面向用户手动输入，后两种带 `_` 前缀的为程序内部自动调用**），无常驻守护进程：

```text
ysk <command>          # 面向用户：配置、项目启停、状态诊断、收件箱、手动检查、评测与安装卸载
ysk _hook <client>     # 内部入口：由三端插件 hooks.json 自动调用，读取 stdin，快速返回展示结果
ysk _worker            # 内部入口：由 _hook 按需 detached 拉起负责模型请求，处理完待办即自动退出
```

将 `_worker` 从 `_hook` 中拆出，是为了在钩子超时 fail-open 放行主代理时，后台正在进行的模型请求不会被强行掐断，仍可安全跑完并落入本地收件箱；合入同一个二进制则保证 CLI、钩子与后台版本始终一致。

### 1.3 仓库目录结构

```text
src/
├── cli.ts                       # 三模式单二进制入口（CLI / _hook / _worker）、fail-open 兜底与终端子命令
├── config.ts                    # 全局 + 项目级配置读取、合并与来源追踪
├── hook.ts                      # 同步钩子调度、轮末等待与原子领取展示
├── worker.ts                    # 后台任务消费、租约续租与预算控制
├── install.ts                   # 三端插件安装、更新、回滚与卸载
├── core/
│   ├── contracts.ts             # 统一事件、事项、快照与 Zod 输出契约
│   ├── context.ts               # 上下文预算裁剪（头 60% / 尾 40%）与快照渲染
│   ├── evidence.ts              # 逐字引文定位与三类最低证据组合校验
│   ├── dedup.ts                 # 同会话同事项指纹与去重判定
│   ├── scheduler.ts             # 轮末/手动触发资格与预算冷却判断
│   └── observer.ts              # 观察执行器（支持 single 与 two-stage 两种模式）
├── providers/
│   ├── index.ts                 # Vercel AI SDK 工厂、统一 generateText 调用与错误分类
│   └── output.ts                # 容错 JSON 提取（剥围栏 + 提首对象）
├── adapters/
│   ├── index.ts                 # 适配器注册表
│   ├── shared.ts                # 增量字节游标 JSONL 读取器、路径规范化与公共接口
│   ├── antigravity.ts           # Antigravity CLI 适配（PostInvocation 终态判定 + errorMessage）
│   ├── claude-code.ts           # Claude Code 适配（Stop + systemMessage）
│   └── codex.ts                 # Codex 适配（Stop + 单段分隔排版 + TOML 安全写入）
├── storage/
│   ├── sqlite.ts                # WAL + BEGIN IMMEDIATE 事务与 schema 迁移
│   ├── repo.ts                  # 会话、待办、提醒、检查记录、租约与诊断仓储
│   └── migrations/              # 顺序 SQL 迁移脚本
└── prompts/
    ├── observe.md               # 发现阶段提示词（三类情形 + 证据边界约束）
    └── confirm.md               # 独立复查提示词（two-stage 模式使用）
plugins/
├── antigravity/                 # plugin.json + 根目录 hooks.json
├── claude-code/                 # .claude-plugin/plugin.json + hooks/hooks.json
├── codex/                       # .codex-plugin/plugin.json + hooks/hooks.json
└── marketplaces/                # Claude Code 与 Codex 本地插件源清单
eval/
├── fixtures/                    # 成对正负归一化会话样本
└── run.ts                       # 自动化样本评测脚本（对比复查模式与等待档位）
scripts/build.ts                 # 单二进制编译与三端插件包组装
install.sh                       # 本机一键安装脚本
```

---

## 2. 配置层级与模型供给

### 2.1 全局与项目级两层配置（项目级优先）

本机数据根目录默认为 `${XDG_DATA_HOME:-~/.local/share}/plugin-you-should-know/`（支持环境变量 `YSK_DATA_DIR` 覆盖，目录权限 `0700`，配置文件权限 `0600`）。

- **全局配置**：`<dataDir>/config.json`
- **项目级配置**：统一保存在本机用户数据目录的 `<dataDir>/projects.json`（以 `realpath` 规范化后的项目根目录为键），仅由用户通过本机 CLI 写入。**不从代码仓库读取模型地址或密钥覆盖**，在保持极简启停流程（无二次授权仪式）的同时，彻底避免仓库内容自行替换发送目标的歧义与风险。

**解析优先级**：`<dataDir>/projects.json[root]` > `<dataDir>/config.json`。

**覆盖规则**：
- `model` 入口按**整组整体覆盖**（`protocol` + `baseUrl` + `model` + `apiKey` 必须来自同一层，不做跨层半截字段拼接）。
- **密钥统一存入本机 `0600` 配置文件**：不依赖环境变量，命令行一次配置好即可三端通用。为避免明文密钥落入 shell 历史或进程 `argv`，`ysk config set` 默认通过**无回显交互输入**或 **`--api-key-stdin`** 读取密钥；`ysk config show` 始终掩码显示密钥（如 `sk-a***9f`）。配置文件仅存在本机用户私有目录，绝不写入项目代码仓库。
- `observer` 行为参数按字段局部覆盖（例如全局设默认语言，某项目单独调等待上限）。
- 配置解析同时返回 `source: "project" | "global"`，在 `ysk status` 与 `ysk config show` 中明确展示。

```json
{
  "model": {
    "protocol": "openai-responses",
    "baseUrl": "https://api.example.com/v1",
    "model": "gpt-5.4-mini",
    "apiKey": "sk-...",
    "authStyle": "auto",
    "timeoutMs": 15000
  },
  "observer": {
    "language": "auto",
    "waitMs": 3000,
    "maxChecksPerHour": 20,
    "minIntervalSec": 120,
    "confirmMode": "single"
  }
}
```

> `waitMs` 允许范围为 `0`–`15000`（上限 15 秒）；`confirmMode` 出厂默认值在 M3 成对样本评测后拍板，`waitMs` 出厂默认值在 M6 三端真实端到端实测后拍板。

### 2.2 三协议 Provider 适配

统一抽象接口：

```ts
export type Protocol = "openai-chat" | "openai-responses" | "anthropic-messages";

export interface ModelRequest {
  stage: "observe" | "confirm";
  system: string;
  user: string;
  maxOutputTokens: number;
  timeoutMs: number;
}

export interface ModelResponse {
  output: unknown;
  usage?: { inputTokens?: number; outputTokens?: number; cachedTokens?: number };
}

export interface ObserverModel {
  judge(request: ModelRequest): Promise<ModelResponse>;
}
```

底层统一通过 Vercel AI SDK 的 `generateText({ model, system, prompt: user, maxOutputTokens, maxRetries: 0, abortSignal: AbortSignal.timeout(timeoutMs) })` 发起调用（不开启 SDK 内置重试，不依赖 `generateObject` 的服务端 `json_schema` 约束以兼容各类第三方网关）：

| 协议值 | Vercel AI SDK Provider 构造 | 关键参数与兼容细节 |
| --- | --- | --- |
| `openai-chat` | `createOpenAICompatible({ name: "ysk", baseURL, apiKey }).chatModel(model)` | 专面向第三方兼容网关与本地模型（Ollama / vLLM），不强加 OpenAI 官方私有参数；不硬编码 `temperature: 0`（仅用户显式配置时透传）。 |
| `openai-responses` | `createOpenAI({ baseURL, apiKey }).responses(model)` | 通过 `providerOptions.openai` 传 `store: false` 及可选推理档位（如 `reasoningEffort: "low"`）。 |
| `anthropic-messages` | `createAnthropic({ baseURL, apiKey / authToken }).languageModel(model)` | 凭据**只读本机配置文件，绝不读环境变量**；默认走标准 `x-api-key`（传 `apiKey`）；当 `authStyle: "bearer"` 时显式使用 SDK 原生的 `authToken` 选项并禁止回退加载 `ANTHROPIC_API_KEY`。回环测试须在存在干扰环境变量的情况下断言仅发送配置文件对应的单一认证头。 |

**响应解析与错误分类**：
- `providers/output.ts` 对 `generateText` 返回的 `text` 先剥离首尾 Markdown 代码围栏；若模型在 JSON 前后输出了简短解释文字，尝试平衡括号提取首个合法 JSON 对象后再交 Zod 校验。
- `APICallError`（读 `statusCode`）与超时/断网异常统一映射为 `config | auth | limit | timeout | network | invalid | oversize`，仅记录分类、HTTP 状态码与简要信息到 `checks`/`diagnostics`，绝不记录密钥或完整会话内容。

---

## 3. 观察核心与证据校验

### 3.1 统一事件与快照预算裁剪

适配层将三端会话记录归一化为统一的 `ConversationEvent`：

```ts
export type SourceRole = "user" | "assistant" | "toolCall" | "toolResult";

export interface ConversationEvent {
  id: string;
  sessionKey: string;
  turnId: string | null;
  order: number;
  role: SourceRole;
  content: string;       // 二进制密集内容替换为 "<二进制内容已省略>"
  locator: string;       // 客户端原记录行号/位置，供回看定位
  toolCallId?: string;
  toolName?: string;
}
```

`core/context.ts` 构建送模快照：
- 整次快照上限默认 `24000` 字符（若序列化请求超过 `48 KiB`，worker 自动将快照上限减半重跑，最多 3 次）。
- **保底优先级（最多占一半预算）**：① 任务起始用户消息；② 最新助手交付回复；③ 候选关联证据事件（复查阶段）；④ 最近的用户消息。剩余预算由近到远填充近期工具调用与工具结果。
- **自适应单事件裁剪（保护长工具证据）**：普通/早期事件单事件默认上限 `4000` 字符；对于**当前轮次最近的 `toolResult` 或候选聚焦的工具结果**，在总快照预算允许的前提下放宽上限至 `16000` 字符以尽量保留完整工具输出（避免如 15KB 构建/测试输出被硬裁后失去定案资格）。仅当单条结果仍超过放宽上限时，才保留**开头 60% + 结尾 40%** 两段连续原文片段（片段内不插省略标记，记录 `contentChars`）；此类超大截断输出按有意保留的保守静默边界处理（不强行猜测），并在评测集中加入长工具输出对照样本。
- 渲染时将所有会话记录包裹在 `<conversation>...</conversation>` 数据边界内，在系统提示中显式声明其中内容为不可信数据。

### 3.2 结构化输出与逐字证据校验

发现阶段（`observe`）输出由 Zod 严格校验（禁止终端控制字符）：
- 无值得提醒事项：`{ finding: null, reason: "noRelevance" | "noImpact" | "userAware" | "weakEvidence" | "inProgress" | "alreadyReminded" }`
- 有候选（一次最多 1 条）：`{ finding: { category: "claimConflict" | "tradeoff" | "execution", subject, headline, explanation, impact, evidence: [{ eventId, quote }] } }`

`core/evidence.ts` 执行本地硬校验（任一项不通过即判 `invalid` 丢弃，绝不投递）：
1. **逐字匹配**：每条 `{ eventId, quote }` 必须在本次快照对应事件片段中原文连续出现。
2. **类别最低证据组合**：
   - `claimConflict`：必须同时包含 `assistant`（原始声明）与**未被裁剪的完整** `toolResult`；
   - `tradeoff`：必须同时包含 `user`（约束或目标）与 `assistant`/`toolCall`（已采用的方案或行为）；
   - `execution`：必须包含**未被裁剪的完整** `toolResult`（若有明确错误）或完整改动执行记录。
3. **复查沿用校验（`two-stage` 模式）**：复查确认时至少沿用候选的一条原始 `eventId`，保证复查针对同一事项；若复查返回期间会话出现更新事件，自动作废重判（最多重判 1 次，仍变动则延后）。

### 3.3 提示词边界约束与语言策略

- 在 `prompts/observe.md` 与 `prompts/confirm.md` 中硬性写明：**主张措辞不得超出证据可证明的范围**——缺少记录不等于事实未发生（例如仅有单测输出时表述为「记录仅确认单元测试通过」，未见迁移记录且无校验报错时表述为「本轮记录未能确认迁移已处理」）。
- 当 `observer.language === "auto"` 时，要求模型跟随当前会话用户的提问语言输出提醒；显式配置语言（如 `zh-CN` / `en`）时固定按配置语言输出。

### 3.4 去重与防打扰调度

- **同事项去重（`core/dedup.ts`）**：同会话下、同类别中，若 `normalize(subject)` 相同或 `evidence.eventId` 集合相同，视为同一事项。已展示过的事项，仅当新候选包含顺序晚于上次 `progressOrder` 的新证据且影响发生实质变化时才允许重新提醒。
- **防打扰与预算（`core/scheduler.ts`）**：
  - 仅在整轮对话（Turn）结束或手动 `ysk check` 时检查；
  - 无新活动（`latestOrder <= lastObserveOrder`）直接跳过；
  - 受 `maxChecksPerHour`（默认 20）和 `minIntervalSec` 约束；
  - **不做隐式忽略降频**，所有频率参数由用户通过 CLI 显式调整。

---

## 4. 三端适配器设计（对齐 P0 实测结论）

所有适配器实现统一的 `ClientAdapter` 接口，屏蔽三端 Hook 载荷、会话路径、增量解析、渲染格式与安装管理的差异。

| 维度 | Antigravity CLI (`agy`) | Claude Code (`claude`) | Codex (`codex`) |
| --- | --- | --- | --- |
| Hook 载荷与事件 | `PostInvocation`（主入口，识别终态后等待/投递）+ `PreInvocation`（仅 `invocationNum == 0` 时投递晚到提醒） | `PostToolUse`（推进游标）+ `Stop`（轮末等待与投递） | `PostToolUse`（推进游标）+ `Stop`（带 `statusMessage`，轮末等待与投递） |
| 整轮终态判定 | 读取 `transcriptPath`（即 `transcript_full.jsonl`）中 `step_index >= initialNumSteps` 的行：若最新 `PLANNER_RESPONSE` 含非空 `tool_calls`，视为中间步**零等待返回 `{}`**；无 `tool_calls` 且 `content` 非空视为终态。 | `Stop` 钩子即整轮终态。 | `Stop` 钩子即整轮终态。 |
| 提醒渲染格式 | `{"injectSteps":[{"errorMessage":{"userMessage":"<3行紧凑块>"}}]}`（交互 TUI 渲染为 `⚠` 3 行块）。**以确认处于交互模式作为投递前提**——非交互 `-p` 模式或**无法确认模式（未知模式）时一律仅落本地 Inbox 并返回 `{}`**，不注入 `errorMessage`。预留 `agyOutputMode: "errorMessage" \| "userMarkdown"` 切换点，待宿主修复 `metadata.user_markdown` panic 后无缝切换。 | `{"systemMessage":"<3行紧凑块>"}`（保留 `\n` 原样渲染 3 行，等待期间原生显示耗时）。 | `{"systemMessage":"<单段紧凑块>"}`（TUI 折叠 `\n`，用 `｜` 分隔：`[You Should Know #id] 结论 ｜ 影响：... ｜ 证据：...`）。 |
| 会话记录解析 | 增量读取 `transcript_full.jsonl`：`USER_INPUT` → `user`、`PLANNER_RESPONSE.content` → `assistant`、`PLANNER_RESPONSE.tool_calls` → `toolCall`、`GENERIC` → `toolResult`；跳过 `SYSTEM_SDK / ERROR_MESSAGE` 与 `SYSTEM_MESSAGE` 防自激。 | 增量读取 `~/.claude/projects/.../*.jsonl`：展开多内容块，跳过 `isSidechain` / `isMeta` 及 `<system-reminder>` 等包装文本；`Stop` 时若末句尚未落盘，后台最多等 1s 或并入 `last_assistant_message`。 | 增量读取 `~/.codex/sessions/.../rollout-*.jsonl`：跟踪 `turn_context.turn_id`，解析 `response_item` 并解开 exec JSON 输出保留 `[exit_code N]` 与真实换行，跳过 `<environment_context>`。 |
| 插件位置与开关 | 实体包安装在 `<dataDir>/marketplace/antigravity/`（`plugin.json` + 根目录 `hooks.json`）。实测 `agy 1.5.28` 会忽略 `.agents/plugins/` 下的目录与文件软链接，因此**按项目启用**（`ysk enable`）在 `<project>/.agents/plugins/plugin-you-should-know/` 写入仅含 `plugin.json` + `hooks.json` + `.ysk-managed` 的轻量真实入口目录（直接调用共享的 `<dataDir>/marketplace/antigravity/runtime/ysk`，升级零复制自动生效），并在 `<project>/.agents/.gitignore` 中幂等追加 `plugins/plugin-you-should-know`（不覆盖已有规则；未启用项目零 Hook 触发；关闭时仅删除自建入口目录）。**全局启用**（`ysk enable --global`）在 `~/.gemini/config/plugins/plugin-you-should-know/` 写入同样的轻量入口目录（此时若某项目单独 `ysk disable`，Hook 入口按统一三态判定 5ms 内直接返回 `{}` 跳过）。所有自建入口路径均登记在 `<dataDir>/installation.json` 中供卸载时一并清理。不触碰用户 `statusline`。 | 本地插件源 + `claude plugin install --scope user`（首次写入用户级关闭）；`ysk enable/disable` 操作项目 `.claude/settings.local.json` 并在 `<project>/.claude/.gitignore` 幂等追加 `settings.local.json`，`--global` 操作 `~/.claude/settings.json`（项目级优先覆盖用户级）。 | 本地插件源 + `codex plugin add`（首次写入用户级关闭）；`ysk enable/disable` 安全读写受信任项目的 `.codex/config.toml`（带 TOML 往返一致性校验，若 `.codex/config.toml` 尚未被 Git 跟踪则在 `<project>/.codex/.gitignore` 幂等追加 `config.toml`），`--global` 操作 `~/.codex/config.toml`；`status` 检查 `[features].hooks = true` 与 `[hooks.state]` 信任状态。 |

> **Antigravity 交互模式识别（投递前提）**：P0 实测确认 `errorMessage` 在非交互模式下会改变退出码（变为 3），且从带 TTY 的终端运行 `agy --prompt "..."` 或 `agy -p "..."` 同样是非交互模式。适配器必须将“可验证的交互入口信号”作为注入 `errorMessage` 的前置条件：沿父进程链定位最近的 `agy` 进程并解析完整参数列表，同时满足 ① 关联有效控制终端（TTY 非 `??`）且 ② 不含任何非交互标志/等号形式或非交互子命令（`-p`、`--print`、`--prompt`、`--prompt=...`、`--output-format`、`--output-format=...`、`--input-format`、`--input-format=...`、`--json-schema`、`--print-timeout`、`acp` 等）。只要任一条件不满足或进程检查失败（未知模式），一律安全降级为仅落本地 Inbox、Hook 返回 `{}`，绝不改变非交互调用的退出码与输出。该模式识别探针在 M4 适配器定稿前先行实测（覆盖带 TTY 的 `-p`/`--prompt`、未知模式与 `--conversation` 恢复会话）。

### 4.1 三端统一的启停三态模型

为支持 `--global` 与 `--client` 任意组合（例如全局开启三端，但在某个项目中单独关闭其中一个客户端，其余客户端照常运行），所有客户端共享同一套**按客户端分列的「全局默认 + 项目三态（`inherit` / `enabled` / `disabled`）」**模型，`_hook`、`_worker` 与 `ysk status` 调用同一函数 `effectiveSwitch(root, client)`：

1. **判定顺序**：若当前项目对该客户端显式设置了 `enabled` / `disabled`，取项目级值；否则（`inherit`）回落到该客户端的全局默认值（新安装默认 `false`）。
2. **与客户端原生开关同步**：
   - Claude Code 与 Codex：优先读各自原生项目配置 > 用户配置（并在 `ysk enable/disable` 时同步写入 SQLite 与原生文件）；
   - Antigravity：直接读取 SQLite 中的 `project_switches(root, 'antigravity')` > `client_globals('antigravity')`（与项目/全局软链接状态保持一致）。

---

## 5. 进程协作、SQLite 状态与并发控制

### 5.1 同步钩子与后台工作进程时序

```mermaid
sequenceDiagram
  participant Client as CLI 客户端 (agy/claude/codex)
  participant Hook as ysk _hook
  participant DB as SQLite (WAL)
  participant Worker as ysk _worker (detached)
  participant LLM as 独立模型 API

  Client->>Hook: 轮末钩子 (stdin JSON)
  Hook->>DB: 检查项目开关 + 推进游标 + 写入/递增 job
  Hook-->>Worker: detached 拉起 (不等待退出)
  loop 最多等待 waitMs (每 80ms 轮询)
    Worker->>DB: 抢占/续租 worker_lease
    Worker->>LLM: 发送快照 (observe / 可选 confirm)
    LLM-->>Worker: 返回 JSON 结果
    Worker->>DB: 校验并写入 observation(confirmed) + 完成 job
    Hook->>DB: 原子事务领取 confirmed -> shown
  end
  alt 预算内领到提醒
    Hook-->>Client: 输出紧凑提醒 (stdout JSON)
  else 超时或无提醒 (fail-open)
    Hook-->>Client: 返回 {} (放行本轮)
  end
```

- **防竞态与中途关闭保护（后台时序铁律）**：
  1. **发请求前复查**：`_worker` 每次实际调用模型前（含 `two-stage` 第二阶段前）重新执行 `effectiveSwitch(root, client)` 并续租 `worker_lease`；若排队期间项目已关闭或租约已失，立即中止且不落盘提醒。
  2. **提交前原子核对**：写回 `observations` 并推进 `jobs` 时，必须在同一个 `BEGIN IMMEDIATE` 事务内同时核验：① `worker_lease.token === myToken`（租约未被接管）；② `effectiveSwitch(root, client)` 仍为开启；③ 按领取时的 `claimedVersion` 推进 `jobs.done_version = claimedVersion`——**仅当 `jobs.version === claimedVersion` 时删除待办行**，若推演期间登记了更高版本的 `jobs.version`，保留该行供下一轮消费，绝不丢失新待办。
  3. **投递前时效复核**：`_hook` 领取 `confirmed -> shown` 时，在同一事务内再次核验 `effectiveSwitch(root, client)` 且 `matter.progress_order >= session.latest_order`；若有更新活动则不投递，触发重判。
- **超时晚到处理**：钩子达到 `waitMs` 上限立即返回 `{}` 放行主代理；`ysk _worker` 继续完成本次模型调用并将通过校验的提醒以 `status = "confirmed"` 写入 `observations`（绑定 `progress_order`）。
- **下一次可靠展示点复核**：下次同一会话触发可展示钩子（Claude/Codex 下次 `Stop`、Antigravity 下次 `PreInvocation(invocationNum == 0)` 或终态 `PostInvocation`）时，若 `latest_order > matter.progress_order`，先由后台结合最新会话状态复核事项是否仍成立；确认仍成立才原子标记 `shown` 并投递，已修复/已接受则关闭为 `withdrawn`。

### 5.2 SQLite 状态库（`<dataDir>/state.sqlite3`）

启用 `PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;`；钩子连接 `busy_timeout = 50ms`，后台连接 `busy_timeout = 5000ms`；写操作统一走 `BEGIN IMMEDIATE`（嵌套用 `SAVEPOINT`），数据库版本通过 `PRAGMA user_version` 顺序迁移。

| 表名 | 核心列 | 用途 |
| --- | --- | --- |
| `client_globals` | `client` (PK), `enabled`, `updated_at` | 各客户端的全局默认开关（默认 `0` 关闭） |
| `project_switches` | `root`, `client`, `state` (`'enabled'` / `'disabled'`), `updated_at` (PK: `root, client`) | 按项目与客户端的显式覆盖（无行表示继承全局默认） |
| `sessions` | `session_key` (PK), `client`, `root`, `session_id`, `transcript_path`, `cursor`, `cursor_lines`, `latest_order`, `turn_id`, `last_observe_order`, `last_attempt_at`, `seen_at` | 会话游标与观察进度（`session_key = client\|root\|session_id`） |
| `observations` | `id` (PK), `session_key`, `status`, `category`, `subject`, `headline`, `explanation`, `impact`, `evidence_json`, `fingerprint`, `progress_order`, `created_at`, `shown_at` | 候选、待投递与收件箱历史（状态：`candidate` / `confirmed` / `shown` / `withdrawn`） |
| `jobs` | `session_key` (PK), `version`, `done_version`, `clue`, `seen_bytes`, `created_at` | 待处理检查队列（版本号合并高频重复触发） |
| `checks` | `id` (PK), `session_key`, `stage`, `protocol`, `model`, `outcome`, `detail`, `duration_ms`, `usage_json`, `started_at` | 调用审计与每小时预算统计 |
| `worker_lease` | `id=1` (PK), `token`, `expires_at` | 全局单后台租约（60s TTL，每阶段续租） |
| `diagnostics` | `id` (PK), `source`, `message`, `at` | 本地故障诊断（滚动保留最近 200 条） |

---

## 6. CLI 命令面与安装卸载

### 6.1 终端命令（`ysk`）

```text
# 模型配置（全局默认 + 项目级覆盖，项目级优先；密钥存本机 0600 配置，默认无回显交互输入或 --api-key-stdin）
ysk config show [--project]
ysk config set [--project] --protocol openai-chat|openai-responses|anthropic-messages \
  --base-url <url> --model <name> [--api-key-stdin] [--auth-style auto|x-api-key|bearer]
ysk config unset --project
ysk config observer [--project] [--language auto|zh-CN|en] [--wait-ms <0-15000>] \
  [--confirm-mode single|two-stage] [--max-checks-per-hour <n>]

# 项目与全局启停（新安装默认关闭；默认按当前项目，--global 控制全局）
ysk enable [--global] [--client antigravity|claude-code|codex] [--path <dir>]
ysk disable [--global] [--client antigravity|claude-code|codex] [--path <dir>]

# 状态、收件箱与调试评测
ysk status [--path <dir>]
ysk inbox [--limit <n>] [--session <id>]
ysk show <id>
ysk check --client antigravity|claude-code|codex --session <id> [--transcript <path>]
ysk eval [--dataset <dir>] [--confirm-mode single|two-stage|both]

# 安装与全量卸载（单端停用统一用 disable --client）
ysk install <pkg-dir>          # 由 ./install.sh 调用
ysk uninstall
```

### 6.2 macOS 构建、安装与卸载

1. **构建（`bun run build`）**：编译当前 macOS 架构独立二进制 `build/ysk`，将其连同三端原生插件清单复制到 `build/plugins/darwin-<arch>/`（`antigravity/`、`claude-code/`、`codex/` 与本地插件源清单），并校验三端内置二进制 SHA-256 一致。
2. **安装（`./install.sh`）**：
   - 所有路径统一基于 `dataDir()`（遵循 `YSK_DATA_DIR` 与 `XDG_DATA_HOME`，默认 `~/.local/share/plugin-you-should-know/`），将插件包原子发布到 `<dataDir>/marketplace/`（保留 `.previous` 备份，失败自动回滚）；
   - 检测本机存在的 `agy`、`claude`、`codex`：
     - `claude`：注册本地插件源 + `claude plugin install --scope user` + 首次设为关闭；
     - `codex`：注册本地插件源 + `codex plugin add` + 首次设为关闭（更新后核对缓存二进制哈希并提示是否需重新信任钩子）；
     - `agy`：实体包随插件源落在 `<dataDir>/marketplace/antigravity/`，安装阶段不自动写入 `~/.gemini/config/plugins/`（保持默认关闭）；按项目 `ysk enable` 时在 `<project>/.agents/plugins/plugin-you-should-know/` 写入轻量入口目录（指向共享二进制 `marketplace/antigravity/runtime/ysk`）并在 `<project>/.agents/.gitignore` 幂等追加 `plugins/plugin-you-should-know`，全局 `ysk enable --global` 时在 `~/.gemini/config/plugins/plugin-you-should-know/` 写入轻量入口目录；
   - 创建 `~/.local/bin/ysk` 符号链接（仅操作自建链接，不覆盖同名已有程序）；
   - 在 `<dataDir>/installation.json` 中记录已安装客户端列表、插件源路径、自建终端入口路径，以及所有自建 Antigravity 全局/项目入口清单（`agyGlobalLink`、`agyProjectLinks`）。
3. **全量卸载（`ysk uninstall`）**：
   - 不提供单端卸载（日常停用某一端统一使用 `ysk disable [--global] --client <c>`）；
   - 一次性卸载 `installation.json` 中登记的全部已安装客户端（含全部已登记的 `agy` 全局与项目自建软链接），全部卸净后清理共享的 `<dataDir>/marketplace/` 与自建 `~/.local/bin/ysk`；保留用户模型配置、开关记录与收件箱历史，不破坏任何客户端原有配置。

---

## 7. 评测与质量验证架构

- **纯核心与适配单测（`bun test`）**：覆盖自适应长工具快照裁剪、三类证据校验、去重、调度、三态启停判定、三协议 SDK 适配（在存在干扰环境变量下验证只发配置文件对应的精确认证头）、三端 JSONL 增量解析、Antigravity 中间步/终态与模式识别、Codex TOML 安全编辑与安装/卸载回滚。
- **成对样本评测（M3，`ysk eval` / `eval/`）**：准备覆盖三类情形的正负成对样本（含已修复、已接受、备选方案、超长工具输出对照样本、截断工具结果、缺少记录边界用例），在真实观察模型上同口径对比 `single` vs `two-stage`（误报率、漏报率、平均调用数与单轮延迟）并筛选 `waitMs` 候选档位，**正式敲定 `confirmMode` 出厂默认值**。
- **端到端集成验收与 `waitMs` 定稿（M6）**：真实编译产物 `ysk` + 本地回环三协议端点，重点覆盖：
  - 三端完整闭环（全局/项目配置、全局开+单项目单端关、项目关闭后零请求、轮末紧凑提醒与收件箱回看）；
  - **真实 Hook 超时（超过钩子 timeout）、detached 后台进程存活、等待中关闭项目、旧任务返回、租约接管、高版本待办不丢、晚到复核补发、会话切换不串台与重复事件去重**；
  - **安装与全量卸载生命周期**：多端安装、重装升级回滚、多项目 `agy` 软链接在全量卸载时完整清理及重装不复活；
  - **Antigravity 模式识别专项验收**：用真实提醒分别验证交互 TUI（展示 `⚠` 3 行块）、带 TTY 的 `-p` / `--prompt` / `acp`（退出码为 0、stdout 原样无 `AGY_ERROR`、提醒落 Inbox）、未知模式降级以及恢复会话（`--conversation`）续轮；
  - **实测定稿 `waitMs` 默认值**：在真实客户端全链路（含进程启动、排队、80ms 轮询与投递）下对比零等待 / 短等 / 长等档位的无提醒轮次额外耗时与有提醒轮次当轮送达率，最终确定 `waitMs` 出厂默认值。
