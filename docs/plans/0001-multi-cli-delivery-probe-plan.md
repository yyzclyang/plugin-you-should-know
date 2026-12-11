# 三端投递能力探针验证计划与实测矩阵

对应设计：[独立观察者产品边界、判断标准与投递契约设计](../designs/0001-observer-product-and-delivery-contract.md)

目标：在 macOS 上用同一条固定 3~4 行假提醒（不调用真实观察模型），在隔离环境里实测 **Antigravity CLI**、**Claude Code** 和 **Codex** 的 Hook 触发、轮末判定、多行展示、等待体验与 fail-open 行为。跑完后回填底部兼容性矩阵，作为 `0002` 技术设计的唯一事实依据。

## 0. 通用约束与固定文案

- **隔离原则**：探针一律使用临时项目目录与隔离客户端配置目录，**不改动用户真实插件配置或日常项目**。
- **固定 3 行测试文案**（三端统一）：
  ```text
  [You Should Know #p0test] 本轮构建失败，交付回复中的「可以合并」缺少构建通过的依据。
  影响：直接合并可能引入无法通过构建的改动。
  证据：[工具结果] "exit code 1: Module not found" · [助手] "改动已完成，可以直接合并"
  ```
- **基础前置检查**：确认本机 `agy`、`claude`、`codex` 版本号、可用性以及非交互/交互启动方式（凡交互式 TUI 渲染表现，必须结合真实交互终端核验，不以 `-p` / `exec` 输出代替 TUI 结论）。

---

## 1. Antigravity CLI (`agy`) 探针（最高优先级）

> 候选路径：原生插件（`plugin.json` + 插件根目录 `hooks.json`）的 `PostInvocation` 注入 `{"systemMessage": {"systemMessage": "", "metadata": {"user_markdown": "..."}}}`；备选 `PreInvocation(invocationNum == 0)` 与自定义状态栏。

| 编号 | 探针项 | 验证步骤 | 必须记录的观测点与判定标准 |
| --- | --- | --- | --- |
| `A1` | **事件顺序与轮末判定** | 同时挂载只写日志的 `PreInvocation`、`PostToolUse`、`PostInvocation`、`Stop` 探针，分别跑：<br>1) **多步工具回合**（读取两个文件并总结）；<br>2) **单步纯文本回合**（直接问答，不调工具）。 | 记录每次触发的 `hookEventName`、时间戳、`invocationNum`、`initialNumSteps`、`Stop.terminationReason`，以及触发瞬间 `transcript.jsonl` 中 `step_index >= initialNumSteps` 的内容。<br>**Pass**：能稳定区分中间步（有 `tool_calls`，零等待返回 `{}`）与终态步（无 `tool_calls`、有 `content`），且纯文本终态确实触发 `PostInvocation` 并早于 `Stop`。 |
| `A2` | **`user_markdown` 渲染与隔离** | 仅在判定为终态的 `PostInvocation` 返回 `injectSteps`（`systemMessage: ""` + `metadata.user_markdown: <固定文案>`）；多步回合中中间步返回 `{}`。下一轮追问主模型是否看到 `#p0test`。 | ① CLI 终端 TUI 是否内联渲染 3 行 Markdown、显示位置是否在助手回复之后；② 中间步是否零弹窗；③ 主模型下一轮是否完全不可见该提醒；④ `transcript.jsonl` 是否记录了该注入 step（确认适配器是否需过滤防自激）。 |
| `A3` | **等待档位与 fail-open** | 终态 `PostInvocation` 分别测试 `0s / 3s / 12s` 延迟，并各测一次非零退出与非法 JSON 输出。 | ① 不同等待档位下终端交互体感；② 异常/超时时是否 fail-open 且不破坏本轮正常结束。 |
| `A4` | **落盘时序与 Hook 网络** | 触发一次大工具输出（>10KB），在 `PostInvocation` 触发瞬间检查 `transcript_full.jsonl` 是否已含完整输出；并在 Hook 及 detached 子进程中实测访问 `127.0.0.1` 与外网 HTTPS。 | ① `transcript_full.jsonl` 是否已 flush（是否需要短等）；② Command Hook 及 detached 后台进程是否受终端沙箱网络限制。 |
| `A5` | **备选路径（仅当 `A1`/`A2` 未通过时）** | 若纯文本终态不触发 `PostInvocation` 或 TUI 不渲染 `user_markdown`，实测 `PreInvocation(invocationNum == 0)` 下一轮兜底注入及自定义状态栏空闲刷新。 | 记录备选路径的实际展示时机与可读性。 |

---

## 2. Claude Code (`claude`) 探针

> 候选路径：原生插件 `hooks/hooks.json` 的 `Stop` 钩子输出 `{"systemMessage": "<固定文案>"}`（不依赖私有/实验 Mod API）。

| 编号 | 探针项 | 验证步骤 | 必须记录的观测点与判定标准 |
| --- | --- | --- | --- |
| `B1` | **`Stop` 展示与多行排版** | 在隔离 `CLAUDE_CONFIG_DIR` 中注册最小插件，`Stop` 输出固定 3 行 `systemMessage`。分别跑多步工具回合与单步纯文本回合；下一轮追问主模型是否看到 `#p0test`。 | ① 3 行多行文本在终端中的实际可见性与排版；② 有工具与纯文本两种收尾是否均正常触发；③ 主模型上下文是否零污染；④ `Stop` 触发瞬间 `transcript_path` 是否已写入本轮最终回复（核对是否需要短等落盘）。 |
| `B2` | **等待档位与 fail-open** | 在 `Stop` 钩子中分别测试 `0s / 3s / 12s` 延迟，以及非零退出/非法 JSON。 | 记录各档位交互体感（是否有等待提示），确认异常与超时均 fail-open 不阻塞结束。 |
| `B3` | **晚到、会话切换与重复触发** | 模拟 `Stop` 超时放行后后台补写待投递状态；验证同一会话下一次触发能否补发、切到另一会话是否绝不串台、重复 `Stop` 事件是否只投一次。 | 确认会话键隔离、幂等不重投、且卸载/禁用后不破坏原有 Hooks 或配置。 |

---

## 3. Codex (`codex`) 探针

> 候选路径：原生插件 `hooks/hooks.json` 的 `Stop` 钩子输出 `{"systemMessage": "<固定文案>"}`（配 `statusMessage`）。

| 编号 | 探针项 | 验证步骤 | 必须记录的观测点与判定标准 |
| --- | --- | --- | --- |
| `C1` | **`Stop` 展示、多行排版与信任** | 在隔离 `CODEX_HOME` 中注册最小插件，`Stop` 输出固定 3 行 `systemMessage`。分别跑多步工具回合与单步纯文本回合；下一轮追问主模型是否看到 `#p0test`。 | ① `/hooks` 首次信任与项目级开关行为；② 3 行文本在终端中的实际排版与可见性；③ 有工具与纯文本收尾是否均触发；④ 主模型上下文是否零污染；⑤ `transcript_path` 落盘时序。 |
| `C2` | **等待档位与 fail-open** | 在 `Stop` 中分别测试 `0s / 3s / 12s` 延迟（配 `statusMessage`）以及非零退出/非法 JSON。 | 记录 `statusMessage` 展示效果与不同等待档位体感，确认异常与超时 fail-open。 |
| `C3` | **晚到、会话切换与重复触发** | 模拟 `Stop` 超时放行后后台补写待投递状态，核对下一次可靠触发点补发、切会话不串台、重复事件不重投。 | 确认会话隔离、不重投，以及卸载后不破坏用户原有 `config.toml` 配置。 |

---

## 4. P0 实测兼容性矩阵（2026-12-11 macOS 实测结果）

| 维度 | Antigravity CLI (`agy`) | Claude Code (`claude`) | Codex (`codex`) |
| --- | --- | --- | --- |
| 实测版本 | `1.5.28` | `2.1.332` | `0.175.0` |
| 多步工具收尾展示 | **通过**：中间 `PostInvocation` 带 `tool_calls`（零等待放行），最终纯文本交付触发 `PostInvocation`（早于 `Stop` 15–21ms）并命中终态判定。 | **通过**：`PostToolUse` 与 `Stop` 正常触发，`Stop` 输出 `systemMessage`。 | **通过**：`PostToolUse` 与 `Stop` 正常触发，`Stop` 输出 `systemMessage`。 |
| 单步纯文本收尾展示 | **通过**：纯文本无工具收尾同样触发 `PostInvocation(invocationNum: 0)`，早于 `Stop` ~15ms。 | **通过**：单步纯文本触发 `Stop`。 | **通过**：单步纯文本触发 `Stop`。 |
| 交互 TUI 多行（3 行）排版 | **通过（用 `errorMessage`）**：在助手回复下方以 `⚠` 警告块**保留换行完整渲染 3 行**；⚠️ 文档中的 `systemMessage + metadata.user_markdown` 在 `1.5.28` 触发内部 panic（`proto_utils.go:34: cannot convert string to message`）不可用。 | **通过**：在助手回复下方以 `⎿  Stop says:` **保留换行完整渲染 3 行**，无需私有 Mod API。 | **通过（注意折叠换行）**：在助手回复下方以 `↳ Hook ·` 展示全部文字，但 **Codex TUI 会将 `\n` 折叠为单段自动换行文本**（适配层需用 `｜` 等清晰分隔符排版）。 |
| 主模型上下文零污染 | **契约 + 间接实测**：官方文档声明 `errorMessage` 不送模；P0 实测写入 `transcript_full.jsonl` 为 `SYSTEM_SDK / ERROR_MESSAGE` 且 `content: ""`（零自激），恢复会话第 2 轮主模型自答「没有」。**说明**：本轮未直接抓包核验外发模型输入，若后续可观测请求体再补充核验当场续轮与恢复续轮。 | **通过（已抓包核验）**：第 2 轮 `--resume` 实测抓包 `messages` 不含提醒文本（`sawP0InTurn2: false`）。 | **通过（已抓包核验）**：第 2 轮 `resume --last` 实测抓包 `input` 不含提醒文本（`sawP0InTurn2: false`）。 |
| Transcript 落盘时序 | **极佳**：`transcriptPath` 直接指向完整版 `transcript_full.jsonl`；15KB 大工具输出与最终回复在 `PostInvocation` 触发瞬间均已完整落盘无截断。 | **注意**：`PostToolUse` 瞬间首条记录可能未落盘（`tExists: false`）；`Stop` 瞬间已含最终回复（交互场景仍建议保留短等/末句合并兜底）。 | **良好**：`Stop` 瞬间 `rollout-*.jsonl` 已含最终回复（`lastLineHasFinal: true`）。 |
| 等待体验与耗时 | `PostInvocation` 支持同步等待；阻塞时长可控。 | 原生在 TUI 显示 `(running Stop hook · Xs)`；实测 3s 等待总耗时 ~3.8s，正常结束。 | 实测 3s 等待总耗时 ~4.1s，正常结束；需首次在交互 TUI 选择 `2. Trust all and continue` 写入 `[hooks.state]`，且需 `[features].hooks = true`。 |
| 异常 / 超时 fail-open | **部分通过（见下）**：`exit 1` 与非法 JSON 均 fail-open（exit 0）。**待验**：真实超过 Hook timeout 的超时行为。 | **部分通过（见下）**：`exit 1` 与非法 JSON 均 fail-open（exit 0）。**待验**：真实超时、detached 后台存活及 `B3`（晚到补发、切会话隔离、重复事件去重）。 | **部分通过（见下）**：`exit 1` 与非法 JSON 均 fail-open（exit 0）。**待验**：真实超时、detached 后台存活及 `C3`（晚到补发、切会话隔离、重复事件去重）。 |
| Hook 网络与环境变量 | **通过**：Command Hook 运行在宿主侧，实测直连 HTTPS 返回 `200`（不受 agent 终端沙箱限制）。 | **通过**：实测直连 HTTPS 返回 `200`。 | **通过**：实测直连 HTTPS 返回 `200`，且完整继承宿主环境变量（66/66）。 |
| **最终采用的投递路径** | **原生插件 + `PostInvocation` 终态判定 + `injectSteps.errorMessage`**（以可验证的交互模式信号为投递前提，非交互 `-p` 或未知模式仅落本地 Inbox；待 `agy` 修复 `metadata.user_markdown` panic 后可无缝切回）。 | **原生插件 + `Stop` 钩子输出 `systemMessage`**（不依赖任何私有 Mod API，跨版本最稳）。 | **原生插件 + `Stop` 钩子输出 `systemMessage`**（适配器做单段清晰分隔排版；首次需用户 `/hooks` 信任）。 |

## 5. P0 实测对 `0002` 技术设计的关键约束

1. **Antigravity CLI 两条重要实测约束**：
   - `agy 1.5.28` 的 `systemMessage.metadata.user_markdown` 存在宿主反射 bug（`hookcaller.go` panic），首版改用 `errorMessage`（在交互 TUI 中渲染为干净的 `⚠` 3 行块，按文档不送模且实测 `transcript` 为空正文、续轮自答未见）；需在适配器中保留协议切换开关，待后续 `agy` 版本修复后再切回 `user_markdown`。同时因 `errorMessage` 会令非交互 `-p` 模式返回 exit 3，**必须将交互模式识别作为投递前提**（非交互 `-p` 与未知模式仅落本地 Inbox、返回 `{}`），并在 `0002` 验收中覆盖交互、`-p`（真实提醒下退出码与 stdout 保持原样）和恢复续轮。
   - `agy` 终端用户可能已配置自定义 statusline（本机实测即有 `ocs` statusline），因此**不覆盖用户 statusline**，直接以 `PostInvocation` 内联展示为主。
2. **Claude Code 彻底告别私有 Mod 绑定**：原生 `Stop` + `systemMessage` 已在 `2.1.332` 真实交互 TUI 中原生支持等待计时与 3 行完整排版，完全不需要绑定小版本的 Mod API。
3. **Codex 适配要点**：`Stop` 输出的 `systemMessage` 会被 TUI 折叠 `\n`，Codex 适配器应采用单行/紧凑分隔格式（如 `结论 ｜ 影响：... ｜ 证据：...`）；安装/状态诊断需提示 `[features].hooks = true` 与首次交互信任。
4. **三端共性利好与待补验证**：三端 Command Hook 均运行在宿主环境、可直接访问 HTTPS 且非零退出/非法 JSON 全部 fail-open；真实 Hook 超时、detached 后台存活、晚到补发及 `B3`/`C3` 跨会话/去重留待 `0002` 端到端集成测试完整补齐。
