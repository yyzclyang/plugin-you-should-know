# Plugin You Should Know (`ysk`)

一个独立于 AI 编程 Agent 的只读观察者，在每轮对话结束时检查可能被你错过的**声明冲突**、**关键取舍**与**未披露执行问题**，以简短提醒呈现给你（默认静默，绝不自动向主代理注入上下文）。

首版面向 macOS，原生支持 **Antigravity CLI (`agy`)**、**Claude Code (`claude`)** 与 **Codex (`codex`)**，使用你自己的模型 API（兼容 `openai-chat`、`openai-responses`、`anthropic-messages` 三种协议）。

## 设计文档

- [独立观察者产品边界、判断标准与投递契约设计](docs/designs/0001-observer-product-and-delivery-contract.md)
- [三端投递能力探针验证计划与实测矩阵](docs/plans/0001-multi-cli-delivery-probe-plan.md)
- [多端运行时架构、三协议接入与 CLI 集成设计](docs/designs/0002-multi-cli-runtime-and-provider-architecture.md)
- [多端运行时研发、样本评测与三端验收计划](docs/plans/0002-multi-cli-runtime-eval-and-e2e-plan.md)

## 构建与安装（macOS）

需要 [Bun](https://bun.sh/)（已验 `1.4.5`）：

```bash
bun install
bun run build
./install.sh
```

安装完成后：
- 三端插件默认保持**关闭**，不会对未启用的项目发起任何模型请求；
- CLI 入口软链接到 `~/.local/bin/ysk`（若不在 `PATH` 中，可加入 `PATH` 或直接调用完整路径；仓库内开发调试也可直接运行 `bun run ysk ...`）。

## 配置与使用

### 1. 配置观察模型与参数

模型配置与 API 密钥**统一保存在本机私有配置文件中（权限 `0600`），不读取环境变量，也不写入项目代码仓库**：
- 全局默认：`~/.local/share/plugin-you-should-know/config.json`（遵循 `YSK_DATA_DIR` / `XDG_DATA_HOME`）
- 项目级覆盖：`~/.local/share/plugin-you-should-know/projects.json`（按 Git 仓库根整组覆盖，项目级优先于全局）
- 录入密钥默认走**无回显交互输入**或 **`--api-key-stdin`**，不提供明文命令行参数；`ysk config show` 始终掩码显示。

观察默认参数：
- 轮末同步等待上限 **`waitMs = 3000`（3 秒）**（可配 `0`–`15000`ms；超时 fail-open 放行主代理，后台继续完成并落入收件箱）
- 复查模式 **`confirmMode = single`**（可选 `single` / `two-stage`）
- 预算与冷却 **`maxChecksPerHour = 20`**、**`minIntervalSec = 120`**

```bash
# 配置全局默认模型（默认交互式无回显输入密钥，或加 --api-key-stdin 从管道读取）
# 命令行 --protocol 支持全称或简写：openai-chat(c) / openai-responses(r) / anthropic-messages(m)
# 配置文件中一律保存规范全称
ysk config set \
  --protocol r \
  --base-url https://api.openai.com/v1 \
  --model gpt-5.4-mini

# 为当前项目单独覆盖模型（整组覆盖，仓库子目录与根目录共享同一项目配置）
ysk config set --project \
  --protocol m \
  --base-url https://api.anthropic.com/v1 \
  --model claude-sonnet-4-5

# 查看当前生效配置（密钥掩码）与移除项目覆盖
ysk config show
ysk config unset --project

# 调整观察参数（默认 waitMs=3000 即 3 秒）
ysk config observer --wait-ms 3000 --confirm-mode single --max-checks-per-hour 20 --min-interval-sec 120
```

### 2. 按项目或全局启停

命令行 `--client` 支持全称或简写：`antigravity`（`agy`）、`claude-code`（`claude` / `cc`）、`codex`（内部与配置统一存全称）。

```bash
# 在目标项目目录中启用（幂等维护 .agents / .claude / .codex 下的本地 .gitignore）
ysk enable

# 仅关闭当前项目的某一个客户端（其余端保持开启）
ysk disable --client codex
ysk disable --client cc

# 全局开启或关闭（项目级设置始终优先于全局）
ysk enable --global
ysk disable --global --client agy
```

> Codex 需在 `~/.codex/config.toml` 中开启 `[features]` 下的 `hooks = true`，并在首次启动时确认信任插件钩子；按项目启用前需先在 Codex 中打开并信任该目录。

### 3. 查看状态、收件箱、手动检查与评测

```bash
ysk status
ysk inbox
ysk show <提醒编号>
ysk check --client cc --session <会话编号> --transcript <记录路径>
ysk eval --confirm-mode both
```

### 4. 全量卸载

```bash
ysk uninstall
```

卸载会清理全部已安装客户端的原生注册、Antigravity 自建插件入口目录与自建 `~/.local/bin/ysk` 软链接，保留你的本机模型配置与收件箱历史；日常只需停用某一端请使用 `ysk disable [--global] --client <客户端>`。
