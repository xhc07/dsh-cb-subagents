# dsh-cb-subagents

把 **CodeBuddy Code** 当成 DSH 里的"可追问子代理"：派任务、看过程、继续追问——全程走官方 CLI 的 ACP 协议，消耗 **CodeBuddy 的额度**（免费/赠金模型照常生效），不占 DSH 的 token。

## 用法

| 工具 | 作用 |
|---|---|
| `cb_delegate(task, name?, cwd?)` | 起一个 CodeBuddy 会话并跑当前任务，返回结果与 `delegateId` |
| `cb_send(delegateId, message)` | 对**同一个** CodeBuddy 会话继续追问（上下文保留） |
| `cb_status(delegateId?)` | 看状态与最近过程（工具调用、计划、最近回答） |
| `cb_cancel(delegateId)` | 取消当前这一轮 |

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
