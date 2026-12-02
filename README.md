# dsh-cb-subagents · NTR 子智能体

把 **dsh-ntr 注册表里的任意 ACP agent**（CodeBuddy / Pi / Claude Code / Codex / OpenCode / Qoder …）当成 DSH 里的"可追问子智能体"：派任务、看过程、继续追问。走官方 CLI 的 ACP 协议，消耗**该 agent 的额度**，不占 DSH 的 token。

agent 列表直接读 `~/.dsh/dsh-ntr/agents.json`：你在 NTR 设置里配了哪些，这里就能派哪些；默认 agent 也跟随 NTR 的 `defaultAgentId`。`~/.dsh/cb-subagents/agents.json` 可再覆盖/新增。

## 用法

| 工具 | 作用 |
|---|---|
| `ntr_delegate(task, agent?, name?, cwd?)` | 起一个 ACP 会话并跑当前任务，返回结果与 `delegateId` |
| `ntr_send(delegateId, message)` | 对**同一个**会话继续追问（上下文保留） |
| `ntr_status(delegateId?)` | 看状态与最近过程 |
| `ntr_cancel(delegateId)` | 取消当前这一轮 |

会话标题旁的操作区里、**「标准模式」与「移动到工作区」之间**的 **⚡ 子代理** 小按钮：点开是一个下浮面板（吸附在按钮下方），列出所有委派的状态、轮数、工具调用流，底部输入框可直接追问，不需要经过主模型。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `CB_SUBAGENT_COMMAND` | `~/.codebuddy/bin/codebuddy` | CodeBuddy CLI 路径 |
| `CB_SUBAGENT_ARGS` | `--acp` | 启动参数 |
| `CB_SUBAGENT_MAX` | `4` | 并发子代理上限 |
| `CB_SUBAGENT_TIMEOUT_MS` | `600000` | 单轮超时 |

状态文件：`~/.dsh/cb-subagents/sessions.json`（记录委派、轮数、最近过程；进程不跨重启，ACP 会话 id 会保留并在下次追问时尝试 `session/load`）。

## 与"原生子代理"的差别

- 不进宿主的 `list_agents` 树（外部后端在宿主契约里是叶子），面板是插件自己画的
- 换模型只能用它自己的 `/model` 或 ACP 配置项
- 审批由 CodeBuddy 自己发起，插件当前自动允许（`auto-allow`）
- 会话全文在 CodeBuddy 自己的库里，DSH 侧只记录摘要与最近过程

## 安装

```bash
dsh plugin --profile desktop add "file:$HOME/Documents/dsh-plugins/dsh-cb-subagents-0.2.4.tgz"
```

## Windows 支持

Windows 上 npm/pnpm 生成的 CLI 入口是 `.cmd` 垫片（`codebuddy.cmd`、`npx.cmd`），而 Node 的 `spawn` 不能直接执行 `.cmd`（自 CVE-2024-27980 起刻意收紧，会抛 `spawn EINVAL`）。本插件用 `lib/launch.js` 处理：

- `.cmd` / `.bat` → 经 `cmd.exe /d /s /c` 启动，命令行自行转义（不用 `shell: true`，避免含空格路径被拆坏）
- 取消时用 `taskkill /T /F` 杀整棵进程树（否则真正的 agent 会变成孤儿）
- `.exe` 与 POSIX 可执行文件行为不变

**注意**：裸命令名在 Windows 上不会被补成 `.cmd`（Node 只尝试 `.exe`）。要让 `claude` / `codex` 这类 `npx` 预设可用，请在 `agents.json` 里显式写 `npx.cmd`。

> 该修复由 Windows 侧 DSH 的诊断与实测提供（复现、根因、21 项断言、真实 spawn 验证），本仓库只是合入并补了文档。
