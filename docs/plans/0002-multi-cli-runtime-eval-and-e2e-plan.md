# 多端运行时研发、样本评测与三端验收计划

对应设计：[多端运行时架构、三协议接入与 CLI 集成设计](../designs/0002-multi-cli-runtime-and-provider-architecture.md) · 产品基线：[独立观察者产品边界、判断标准与投递契约设计](../designs/0001-observer-product-and-delivery-contract.md)

目标：按里程碑完成 macOS 首版（支持 **Antigravity CLI**、**Claude Code** 和 **Codex**），并通过成对样本评测拍板默认复查策略与轮末等待时长，最终完成三端真实编译产物的端到端闭环验收。

---

## M1：项目脚手架、配置层级与 SQLite 状态层

### 任务清单
1. 初始化工程配置：`package.json`（依赖 `zod`、`ai`、`@ai-sdk/openai-compatible`、`@ai-sdk/openai`、`@ai-sdk/anthropic`；开发依赖 `@types/bun`、`typescript`）、`tsconfig.json`、`.gitignore`（忽略 `build/`、`node_modules/`、`archive/`、`agent-observer-development.md` 等）与 `src/text.d.ts`；初始化后立即做一次 `bun build --compile` 冒烟验证 Vercel AI SDK 的单二进制打包兼容性。
2. 实现 `src/config.ts`：
   - 数据目录 `${XDG_DATA_HOME:-~/.local/share}/plugin-you-should-know/`（支持 `YSK_DATA_DIR` 覆盖，目录 `0700`、文件 `0600`）；
   - 全局配置 `config.json` 与本机项目覆盖 `projects.json`（以 `realpath` 为键，绝不从代码仓库读取模型地址或密钥）；
   - 实现 `model` 整组整体覆盖与 `observer` 按字段局部覆盖，返回生效配置及来源标注（`project` / `global`）；
   - 原子写入（临时文件 + `renameSync`），统一错误类型 `YskError`。
3. 实现 `src/storage/`：
   - `sqlite.ts`：WAL 模式、`busy_timeout`、`BEGIN IMMEDIATE` / `SAVEPOINT` 事务封装、`PRAGMA user_version` 顺序迁移；
   - `migrations/001-initial.sql`：创建 `client_globals`、`project_switches`、`sessions`、`observations`、`jobs`、`checks`、`worker_lease`、`diagnostics` 八张表；
   - `repo.ts`：三态启停统一判定 `effectiveSwitch(root, client)`（支持全局默认 + 项目单端 `enabled`/`disabled`/`inherit`）、会话游标、提醒存取、待办版本号合并、全局租约抢占/续租/释放、检查审计计数与滚动诊断日志。

### 里程碑验收
- `bun run typecheck` 通过（0 错误）。
- `tests/unit/config.test.ts`、`tests/unit/storage.test.ts` 通过：覆盖全局/项目整组覆盖、文件权限 `0600`、密钥掩码、全局开+项目单端关三态判定、并发写锁事务、租约续租与待办版本号递增。

---

## M2：观察核心与三协议 Model Provider

### 任务清单
1. 实现 `src/core/` 纯逻辑模块（零客户端依赖）：
   - `contracts.ts`：统一事件、快照、提醒与 Zod 输出契约（过滤终端控制字符）；
   - `context.ts`：上下文预算裁剪（保底优先级占一半预算、近期/聚焦 `toolResult` 自适应放宽至 16000 字符保护长工具证据、超限事件头 60% + 尾 40% 连续原文片段、`<conversation>` 数据边界渲染）；
   - `evidence.ts`：逐字原文定位校验 + 三类最低证据组合硬校验（拒收被裁剪的工具结果作为 `claimConflict`/`execution` 定案依据）；
   - `dedup.ts`：同会话同事项指纹匹配与新证据重提规则；
   - `scheduler.ts`：整轮终态/手动触发资格、无新活动跳过、冷却与每小时预算上限（不做隐式忽略降频）；
   - `observer.ts`：统一执行入口，原生支持 `confirmMode: "single" | "two-stage"` 两种模式，复查期间出现新活动自动作废重判（最多重判 1 次）。
2. 编写 `src/prompts/observe.md` 与 `src/prompts/confirm.md`：
   - 覆盖三类情形（声明冲突、约束偏离/重要取舍、关键执行事实与遗漏）；
   - 明确「主张不得超出证据可证明的范围」措辞铁律；
   - 支持 `language: "auto"` 跟随用户会话语言或固定语言输出。
3. 实现 `src/providers/`：
   - `output.ts`：剥离 Markdown 代码围栏 + 容错提取首个合法 JSON 对象；
   - `index.ts`：基于 Vercel AI SDK（`generateText` + `createOpenAICompatible` / `createOpenAI().responses` / `createAnthropic`，`maxRetries: 0`；Anthropic Bearer 使用 SDK 原生 `authToken` 选项），实现统一 `ObserverModel` 接口与 `APICallError` 错误分类（`config | auth | limit | timeout | network | invalid | oversize`）。

### 里程碑验收
- `tests/unit/core.test.ts` 通过：覆盖三类证据校验、长工具输出（如 15KB）完整保留与超限截断拒收、头尾裁剪逐字匹配、同事项去重、单阶段与两阶段复查状态流转。
- `tests/unit/providers.test.ts` 通过：验证凭据只读配置文件不读环境变量（在存在干扰 `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` 环境变量下，本地回环断言仅发送配置文件对应的单一认证头，且 Anthropic Bearer 仅发 `Authorization` 不混发 `x-api-key`）、超时、401/429/500 错误分类与容错 JSON 解析。

---

## M3：成对样本评测（拍板 `confirmMode` 默认值，筛选 `waitMs` 候选）

### 任务清单
1. 在 `eval/fixtures/` 构建不少于 **10 组（20 条）** 成对正负归一化会话样本，覆盖：
   - 声明与工具结果冲突（构建失败宣称可合并 vs 修复后重跑通过；只跑单测宣称全量通过）；
   - 约束偏离与重要取舍（离线需求改联网采用 vs 仅备选 vs 用户明确接受；长回复顺带提及重要取舍）；
   - 关键执行事实与遗漏（迁移检查明确报错 vs 仅有模型改动未见迁移记录的边界措辞；隐藏副作用警告）；
   - 边界样本（长工具输出 15KB 完整定案 vs 超大截断输出保守静默、关键记录缺失、同一事项已提醒且影响未变、纯风格问题）。
2. 实现 `eval/run.ts`（并暴露为 `ysk eval`）：
   - 同一批样本上分别跑 `single` 与 `two-stage`，统计误报率、漏报率、证据校验失败率、平均调用次数与单轮模型延迟（P50/P95）；
   - 基于模型延迟初步筛选 `waitMs` 候选档位（最终默认值留待 M6 实测含进程启动与投递的全链路耗时后拍板）。
3. 将实测数据回填至本文档末尾「M3 评测记录」，正式敲定并写入 `confirmMode` 出厂默认值。

### 里程碑验收
- `ysk eval` 在真实观察模型上完整跑通并输出对照报表；默认 `confirmMode` 有实测数据支撑。

---

## M4：三端适配器、同步钩子与后台 Worker

### 任务清单
1. 实现 `src/adapters/shared.ts`：增量字节游标 JSONL 读取器（容忍半行/坏行、文件变短从头重建、二进制密集内容省略）、路径 `realpath` 规范化与公共 `ClientAdapter` 接口。
2. 实现三端适配器（**前置步骤**：定稿 `antigravity.ts` 前先用探针实测带 TTY 的 `agy -p` / `agy --prompt=...`、`acp`、未知父进程与 `--conversation` 恢复会话的进程参数信号）：
   - `src/adapters/antigravity.ts`：`transcript_full.jsonl` 解析（跳过 `SYSTEM_SDK / ERROR_MESSAGE` 与 `SYSTEM_MESSAGE`）、`PostInvocation` 终态判定（中间 `tool_calls` 步零等待返回 `{}`）、**完整参数解析 + TTY 交互模式前提**（拒绝 `-p`/`--print`/`--prompt`/`--prompt=...`/`--output-format`/`--input-format`/`--json-schema`/`--print-timeout`/`acp` 等非交互标志及无 TTY/未知模式，统一降级仅落 Inbox 返回 `{}`）、`injectSteps.errorMessage` 3 行格式化（预留 `userMarkdown` 切换开关）。
   - `src/adapters/claude-code.ts`：JSONL 多块展开、跳过 `isSidechain`/`isMeta` 及包装标签、`Stop + systemMessage` 3 行格式化、末句短等落盘合并。
   - `src/adapters/codex.ts`：`rollout-*.jsonl` 解析（跟踪 `turn_id`、解开 exec JSON 输出保留 `[exit_code N]`）、`Stop + systemMessage` 的 `｜` 单段分隔排版、带 TOML 往返一致性校验的 `.codex/config.toml` 安全读写。
3. 实现 `src/hook.ts`、`src/worker.ts` 与三模式入口：
   - 同步钩子通过 `effectiveSwitch(root, client)` 校验开关、推进游标、写入/递增待办、detached 拉起 `ysk _worker`、按 `waitMs` 轮询并在原子事务中核对开关与 `progress_order >= latest_order` 后领取 `confirmed -> shown`；
   - `_worker` 在每次发模型请求前复查 `effectiveSwitch` 并续租；提交结果与推进 `jobs.done_version` 在同一 `BEGIN IMMEDIATE` 事务中核对租约令牌、开关状态与领取版本（存在更高版本待办时绝不删除待办行）；
   - 超时 fail-open 放行，后台继续跑完；下一次可靠展示点先结合最新进度复核再投递；
   - 整次请求超 `48 KiB` 时快照上限自动减半重试（最多 3 次）；任何未捕获异常静默 fail-open 并写 `diagnostics`。

### 里程碑验收
- `tests/unit/adapters.test.ts` 通过：覆盖三端样本解析、Antigravity 中间步/终态与完整参数模式判定（含 `--prompt=...` 与未知模式降级）、Codex TOML 安全编辑与单段排版。
- `tests/integration/hook-worker.test.ts` 通过：覆盖 80ms 轮询当场投递、超时晚到下轮复核（已修复自动撤回）、**等待/推理中途关闭项目、旧任务晚返回、租约接管、高版本待办不丢**、全局开+项目单端关、跨会话隔离、并发钩子幂等领取、超限收紧与故障 fail-open。

---

## M5：CLI、三端原生插件包、构建与 macOS 安装回滚

### 任务清单
1. 实现 `src/cli.ts`：支持 `config show`（密钥掩码）/`set`（默认无回显交互输入或 `--api-key-stdin`）/`unset`/`observer`（全局与 `--project`）、`enable` / `disable`（按项目与 `--global`，支持 `--client` 过滤）、`status`、`inbox`、`show`、`check`、`eval`、`install`、`uninstall`。
2. 编写三端插件清单：
   - `plugins/antigravity/`（`plugin.json` + 根目录 `hooks.json`）
   - `plugins/claude-code/`（`.claude-plugin/plugin.json` + `hooks/hooks.json`）
   - `plugins/codex/`（`.codex-plugin/plugin.json` + `hooks/hooks.json`）
   - `plugins/marketplaces/`（Claude Code 与 Codex 本地插件源清单）
3. 实现 `src/install.ts`、`scripts/build.ts` 与 `install.sh`：
   - `bun run build` 编译单二进制 `ysk`（关闭 `autoloadDotenv`/`autoloadBunfig`）并组装 `build/plugins/darwin-<arch>/`，校验三端二进制哈希一致；
   - `./install.sh` 统一按 `dataDir()`（遵循 `YSK_DATA_DIR`/`XDG_DATA_HOME`）原子发布到 `<dataDir>/marketplace/`（失败自动回滚 `.previous`）、注册本机已安装的 Claude Code / Codex（默认用户级关闭）、不向 `~/.gemini/config/plugins/` 写全局软链接、建立自建 `~/.local/bin/ysk` 软链接，并在 `installation.json` 记录已安装端与自建 `agy` 软链接清单；
   - `ysk enable` 按项目启用时同步写入三态表并为三端各自配置目录幂等维护 `.gitignore`（不覆盖已有规则）：Antigravity 在 `<project>/.agents/plugins/plugin-you-should-know` 建软链接并登记进 `installation.json`、向 `.agents/.gitignore` 追加 `plugins/plugin-you-should-know`；Claude Code 向 `.claude/.gitignore` 追加 `settings.local.json`；Codex 在 `.codex/config.toml` 未被 Git 跟踪时向 `.codex/.gitignore` 追加 `config.toml`。`ysk disable` 仅关闭开关或删除自建软链接，不删除用户 `.gitignore` 规则；`--global` 对应操作 `~/.gemini/config/plugins/` 与 Claude/Codex 用户级开关；
   - `ysk uninstall` 仅做全量卸载（单端停用统一用 `ysk disable [--global] --client <c>`），一次性移除 `installation.json` 中登记的全部客户端与全部 `agy` 全局/项目自建软链接，全部卸净后清理共享 `<dataDir>/marketplace/` 与 `~/.local/bin/ysk`，保留用户模型配置、开关记录与收件箱历史。
4. 更新 `README.md` 的安装、配置与日常使用说明。

### 里程碑验收
- `bun run build` 编译成功，产物结构与二进制哈希校验通过。
- `tests/integration/install.test.ts` 通过：隔离环境验证首次安装（默认关闭）、重装升级保留配置、单端失败自动回滚、按项目启用（含三端 `.gitignore` 幂等写入与关闭清理）、全局开+项目单端关、以及全量卸载时多项目 `agy` 软链接完整清理与重装不复活。

---

## M6：三端真实编译产物端到端验收与 `waitMs` 定稿

### 验收清单
1. **三端闭环验证**（使用真实编译产物 `build/plugins/darwin-<arch>/.../ysk` + 本地回环三协议端点）：
   - 全局配置与项目级覆盖生效顺序（项目级优先，整组覆盖，清除后回退全局）；
   - 全局开启 + 单项目单端关闭（确认该端停发、同项目其余端照常运行）、项目全部关闭后零新请求；
   - 轮末紧凑提醒展示与 `ysk inbox` / `ysk show` 回看详情；卸载不破坏客户端原有 Hooks、statusline 与其他配置。
2. **P0 遗留运行时项补齐验证**：
   - 真实 Hook 超时（超出 `hooks.json` timeout）不阻塞主代理结束本轮；
   - detached `ysk _worker` 在 Hook 退出后存活并完成写入，下一次可靠触发点复核后补发（已修复则撤回）；
   - 切换会话绝不串台、重复事件幂等不重投。
3. **Antigravity 模式识别专项验收**：
   - 交互 TUI：真实提醒在助手回复下方以 `⚠` 3 行块正常展示；
   - 带 TTY 的非交互 `-p` / `--prompt` / `--prompt=...` / `acp`：触发真实提醒时退出码保持 `0`、stdout 原样无 `AGY_ERROR`、提醒正常落入 `ysk inbox`；
   - 未知模式降级与恢复会话（`--conversation`）：当场续轮与恢复续轮正常推进游标且不自激。
4. **`waitMs` 默认值实测定稿**：
   - 在真实三端全链路（含进程启动、排队、80ms 轮询与投递）下对比零等待 / 短等 / 长等候选档位的无提醒轮次额外耗时与有提醒轮次当轮送达率，正式回填并锁定 `waitMs` 出厂默认值。

---

## M3 / M6 实测记录

- **M3 样本评测框架**：已完成 10 组成对正负样本（20 条，`eval/fixtures/`）与 `ysk eval` 脚本（单测通过）；真实观察模型实跑待用户通过 `ysk config set` 配置密钥后执行 `ysk eval --confirm-mode both` 补录（当前默认 `confirmMode = "single"`）。
- **M6 编译产物端到端验收**：
  - `tests/integration/e2e.test.ts`（使用真实 `build/plugins/darwin-arm64/antigravity/runtime/ysk` + 本地回环三协议端点）：全部通过（覆盖全局/项目覆盖与环境变量隔离、Claude/Codex/Antigravity 三端闭环、全局开+单项目单端关、超时 fail-open + detached `_worker` 存活 + 下轮复核撤回、跨会话隔离与重复幂等）。
  - **真实 `agy 1.5.28` 实测发现与修复**：实测发现 `agy 1.5.28` 会忽略 `.agents/plugins/` 下的目录与文件软链接，已改为写入轻量真实入口目录（`plugin.json` + `hooks.json` + `.ysk-managed` 直接调用共享二进制）；随后实测 `script -q /dev/null agy --prompt "..."`（带 TTY 的非交互调用）确认命中回环观察端点、退出码保持 `0`、stdout 无 `AGY_ERROR`、提醒落入 `ysk inbox`。
  - **同步等待实测（编译产物全链路，管道总开销仅 ~100–215ms）**：
    - `waitMs = 0, modelMs = 1200`：无提醒额外耗时 `36ms`，有提醒 `76ms`，当轮送达 `false`（全部走下轮/Inbox）
    - `waitMs = 3000, modelMs = 1200`：无提醒额外耗时 `1356ms`（提前结束不空等），有提醒 `1391ms`，当轮送达 `true`
    - `waitMs = 3000, modelMs = 3500`：无提醒额外耗时 `3046ms`，有提醒 `3079ms`，超时 fail-open 放行并落 Inbox
    - `waitMs = 5000, modelMs = 3500`：无提醒额外耗时 `3601ms`，有提醒 `3715ms`，当轮送达 `true`
  - **M6 拍板默认值**：`waitMs = 3000`（3 秒，兼顾快速模型当轮直达与慢速模型无感 fail-open，用户可通过 `ysk config observer --wait-ms <0-15000>` 自行调整）。
  - **待联调补充项**：`tests/integration/e2e.test.ts` 已覆盖应用级 `waitMs` 超时（150ms 等待 vs 450ms 模型延迟）与 detached 后台存活；真实模型 `ysk eval --confirm-mode both` 指标对照，以及各客户端 `hooks.json` 20 秒宿主强制超时验证列为真机配置密钥后的联调补充项。
