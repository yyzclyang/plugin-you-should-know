# you-should-know

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Claude Code & Codex](https://img.shields.io/badge/Claude%20Code%20%26%20Codex-plugin-6f42c1)](https://github.com/yyzclyang/plugin-you-should-know)
[![Last commit](https://img.shields.io/github/last-commit/yyzclyang/plugin-you-should-know/master)](https://github.com/yyzclyang/plugin-you-should-know/commits/master)

一个给 **Claude Code** 和 **Codex** 的后台只读观察者。每个会话里，主代理每完成 5 轮回答，插件就会借用当前宿主的只读会话分叉——复用会话自身的模型、认证与历史上下文——让「第二双眼睛」回答一个问题：**刚才的工作中，有没有一件用户可能还不知道，知道后能做出更好的决定，或更深入地理解当前工作的事？**

每次检查最多给出一条提醒，顺便记下一条项目便签；大多数时候保持安静。提醒在 Claude Code 中画成输入框上方的原生卡片，在 Codex 中于下次普通输入时内联补发：

```text
╭────────────────────────────────────────────────────────────╮
│ ⚑ 注意 · 三个实例各自保存一份缓存                            │
│ 更新后，请求落到另一个实例时可能仍会读到旧资料。              │
│ 1: 展开  2: 已知  3: 讨论  0: 关闭                          │
╰────────────────────────────────────────────────────────────╯
```

观察者只读，不调用工具、不改文件、不阻塞主回合，也不会主动和主代理对话。提醒、展开和反馈默认留在主对话之外；只有你主动选择「讨论」，选中的内容才会交给主代理。

## 安装与开启

插件全局安装后**默认关闭，按本地 Git 项目开启**。两端独立保存项目开关，开启一次即覆盖该仓库的全部子目录、分支以及已有和新建的关联工作树。

### Claude Code

在终端会话的输入框里运行：

```text
/plugin install you-should-know --marketplace yyzclyang/plugin-you-should-know
```

在 shell 里，等价的安装与更新命令是：

```bash
claude plugin install you-should-know --marketplace yyzclyang/plugin-you-should-know
claude plugin update you-should-know
```

本地调试也可以直接挂载插件目录：

```bash
claude --plugin-dir ./plugins/claude-code
```

进入目标 Git 仓库后，执行 `/ysk on` 开启当前项目的 Claude Code 观察。

### Codex

先添加本仓库作为插件市场，再安装插件（Codex 端使用纯标准库 `python3`，需要系统具备 `git` 与 `python3`）：

```bash
codex plugin marketplace add yyzclyang/plugin-you-should-know
codex plugin add you-should-know@you-should-know
```

后续更新：

```bash
codex plugin marketplace upgrade
codex plugin add you-should-know@you-should-know
```

本地调试也可以直接添加本地仓库路径：

```bash
codex plugin marketplace add ./plugin-you-should-know
codex plugin add you-should-know@you-should-know
```

进入目标 Git 仓库后，输入 `ysk on` 开启当前项目的 Codex 观察。

## 它提醒什么

每条提醒带两种标签之一，判断标准不同：

- **⚑ 注意**——关于刚才发生或即将落地的具体后果：被遗漏的风险、未经核实的结论、尚未充分说明的重要取舍（哪怕方案本身合理，也可以点出隐含代价）。
- **💡 你应该知道**——关于刚才用到的技术本身：值得长期理解的原理、机制或边界限制，即便当前实现完全正确、眼前的决定无需改变，也有学习价值。

纯聊天、架构讨论和编码一视同仁，每满 5 轮完整回答检查一次。重大风险优先，其次参考用户近期兴趣。要过门槛，提醒必须基于会话中的真实依据、给出具体对象，让用户离开这段对话后仍能读懂。主代理已经讲清的内容、用户明确接受的取舍、单轮内已经自行修复的偶发报错，以及泛泛的风格建议，都会跳过。大多数检查以沉默结束——这是有意设计的。

## 卡片与交互

- **两个长度，一次生成。** `body` 是默认展示的一句话后果或原理，`detail` 是同一次分叉里写好的完整解释与依据。`1 展开` 与 `1 收起` 只在本地切换显示，不再调用模型。
- **统一操作编号（0–6）。** 默认提供 `1 展开` · `2 已知` · `3 讨论` · `0 关闭`；展开后增加 `4 有帮助` · `5 没帮助` · `6 判断错误`。Claude Code 可直接点击卡片按钮或按热键，也可以用 `/ysk 0`–`/ysk 6`；Codex 通过单行指令 `ysk 0`–`ysk 6` 操作（裸数字、代码块、多行粘贴和普通句子一律原样放行）。
- **反馈互不串味。** `2 已知` 只记录已掌握的主题（通用主题记入全局，项目特有事实留在项目内）；`4` / `5` 记录帮助程度作为兴趣参考；`6 判断错误` 否定本条判断并关闭，**不改变兴趣权重**，附带说明（如 `ysk 6 权限由网关统一处理`）会直接存为项目便签。
- **讨论防注入与草稿保留。** 选择 `3 讨论` 会先剥离终端控制字符，并在开头注明来源为观察者、仅供核对、不代表授权修改。Claude Code 会把它填入输入框并保留你已写的草稿，由你确认发送；Codex 通过 `hookSpecificOutput.additionalContext` 随 `ysk 3 [追问]` 一起送达主代理。
- **Codex 可选快捷菜单。** 默认不改动任何键位配置。需要时可执行 `ysk shortcuts on` 启用 `Alt+Y` 后按 `0`–`6` 的预设；检测到已有配置冲突时保留原配置，`ysk shortcuts off` 只撤销插件写入且未被你修改的行。

## 命令

下表使用 Codex 形式；Claude Code 对应加 `/` 前缀（如 `/ysk on`、`/ysk 3 追问内容`）。

| 命令 | 作用 |
| --- | --- |
| `ysk on` / `ysk off` | 开启 / 关闭本端对当前 Git 项目的观察（覆盖全部工作树） |
| `ysk status` | 查看项目开关、本会话计数（`N / 5`）、运行状态、最近结果与用量 |
| `ysk check` | 立即对当前会话做一次后台检查（不改变自动 5 轮计数） |
| `ysk` | 回看本会话最近 30 条已展示提醒（含已关闭项） |
| `ysk 1` | 展开 / 收起当前提醒 |
| `ysk 2` | 标记已知并关闭提醒 |
| `ysk 3 [追问]` | 引用当前提醒与主代理讨论 |
| `ysk 4` / `ysk 5` | 展开后记录「有帮助」或「没帮助」 |
| `ysk 6 [纠正内容]` | 展开后标记判断错误并关闭；附带说明时记为项目便签 |
| `ysk 0` | 关闭当前提醒，不改变任何偏好 |
| `ysk memory` | 分组列出全局与当前项目的已知主题、兴趣和便签（带操作编号） |
| `ysk memory edit <编号> <新内容>` | 在本地纠正上次列表中的指定条目 |
| `ysk forget <编号>` | 预览待删条目及范围，再以 `ysk forget confirm` 确认或 `ysk forget cancel` 取消 |
| `ysk shortcuts on\|off\|status` | （仅 Codex）启用、撤销或查看可选的 `Alt+Y` 数字预设 |

关闭观察后仍可随时通过 `memory` 和 `forget` 管理已有记忆。

## 记忆、成本与隔离

两端共享 `~/.local/share/you-should-know/` 下的两类 JSON 文件（目录 `0700`、文件 `0600`，共用 `.lock` 短时写锁与同目录原子替换）：

- **`global.json`**：仅保存可脱离项目背景复用的通用已知主题和兴趣反馈，不存项目路径、内部标识或敏感原文。
- **`projects/<项目编号>.json`**：以 Git 公共目录物理路径的 SHA-256 作为项目编号（关联工作树共用、独立克隆隔离），保存两端独立开关、项目已知主题、30 天展示去重记录和最多 30 条自然语言项目便签（每条不超过 100 字，每次检查最多自动新增或替换 1 条）。

一次检查只发起一次宿主只读分叉（Claude Code 使用 `$.model.fork`，Codex 使用 `codex exec --sandbox read-only --ephemeral fork` 并事前禁用终端、文件、联网、MCP 与子代理工具）。分叉复用原会话模型与认证，仍会产生额外模型用量，缓存命中取决于宿主与服务商；检查所需的少量记忆会随分叉发给当前宿主服务商，请在信任其模型服务商的项目里开启。详细设计见 [docs/designs/0001-session-reminders.md](docs/designs/0001-session-reminders.md)。

## 许可证

MIT——见 [LICENSE](LICENSE)。
