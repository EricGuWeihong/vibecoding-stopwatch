# Codex 与 Claude 接入方式

更新日期：2026-08-09

## 结论

推荐让电脑端 Bridge 负责连接 Codex/Claude，StopWatch 只连接 Bridge。固件只理解统一的会话、状态、消息、语音和控制协议。

Bridge 必须原生覆盖 macOS 与 Windows；Windows 还需区分 Provider 运行在原生、Git Bash 或 WSL。设备路由只使用稳定的 Provider/Session 标识，不能依赖当前焦点窗口。

## Codex

官方资料：

- [Codex App Server](https://developers.openai.com/codex/app-server)
- [Codex SDK](https://developers.openai.com/codex/sdk)
- [Codex 非交互模式](https://developers.openai.com/codex/noninteractive)
- [Codex App 已支持 Windows](https://openai.com/index/introducing-the-codex-app/)
- [Codex Windows Sandbox 设计](https://openai.com/index/building-codex-windows-sandbox/)

### App Server

Codex App Server 是 Codex 富客户端使用的接口，官方说明其适合深度集成，覆盖认证、对话历史、审批和流式 Agent 事件。

它最适合作为本项目 Codex Adapter 的受控本机接口，因为 StopWatch 需要：

- 持续会话与历史；
- 结构化任务事件；
- 审批状态；
- 流式进度；
- 取消与继续会话。

官方文档同时说明远程 WebSocket 传输目前是实验性能力，并要求非本地连接使用带认证的 TLS；明文 WebSocket 只用于 localhost/SSH 转发。因此 App Server 只监听 localhost，由 Bridge 在进程内或本机回环地址连接，Bridge 再向 StopWatch 暴露更小、更稳定的协议。

App Server 可以列出 `cli`、`vscode`、`appServer` 等来源的持久线程并按 ID 读/恢复，但官方没有定义两个客户端并发写同一活动线程的仲裁语义。Bridge 只能把自己创建或已显式导入并取得所有权的线程标为 Managed；活动外部线程默认只读。

### SDK / 非交互模式

SDK 和 `codex exec` 更适合一次性自动化或 MVP 技术验证，例如：

- 从 StopWatch 发起一个有明确工作目录和提示词的新任务；
- 流式收集 JSONL 事件；
- 获得最终结果与退出状态。

限制是会话、审批和交互深度通常不如 App Server 路径。

## Claude Code

官方资料：

- [Claude Code CLI reference](https://docs.anthropic.com/en/docs/claude-code/cli-usage)
- [Claude Code Agent SDK](https://docs.anthropic.com/en/docs/claude-code/sdk)

Claude Code CLI 支持：

- `claude -p` 非交互调用；
- `--output-format json` 或 `stream-json`；
- `--input-format stream-json`；
- `--resume` / `--continue`；
- `--permission-mode`；
- `--max-turns`；
- 指定工作目录和允许/禁止工具。

Agent SDK 提供 TypeScript/Python 程序化接口和异步消息流，适合构建 Claude Adapter。

`--resume`/Agent SDK 的 session ID 证明持久转录可以恢复，不等于能附着并控制一个正在其他 Claude REPL 中执行的会话。Claude Adapter 采用与 Codex 相同的所有权分类和 Fail Closed 规则。

[Claude Code 官方安装说明](https://docs.anthropic.com/en/docs/claude-code/getting-started)支持 macOS 10.15+ 与 Windows 10+；Windows 可使用 WSL 1/2 或 Git for Windows。Bridge 因此需要显式记录 Provider 执行后端和路径命名空间。

## 统一 Provider 模型

Bridge 不应把上游原始事件直接传给固件。建议归一化为以下状态：

```text
offline
idle
starting
thinking
tool_running
waiting_approval
waiting_user
completed
cancelled
error
```

展示层再映射为 `Running / Needs input / Ready / Blocked` 四个主语义，便于统一通知、全局优先级和未来 Pet Renderer。详细状态仍保留用于诊断和操作判断。

建议的核心对象：

```json
{
  "sessionId": "local-stable-id",
  "provider": "codex",
  "title": "Fix login redirect",
  "project": "example-app",
  "state": "tool_running",
  "summary": "Running unit tests",
  "startedAt": "2026-08-09T10:30:00+08:00",
  "requiresAction": false
}
```

建议的设备命令：

```text
session.list
session.select
prompt.send
voice.start / voice.chunk / voice.end
task.cancel
approval.reject
approval.approve_once
approval.approve_for_session
approval.revoke_session
status.subscribe
settings.update
```

首版提供 Reject、Approve Once、Approve for Session 和 Interrupt。统一动作不代表上游实现相同：

- Codex App Server 原生决策为 `accept / acceptForSession / decline / cancel`，请求带 thread/turn/item 与命令、文件、网络或权限上下文。
- Claude CLI 使用官方 `--permission-prompt-tool` 把工具名和输入交给 Bridge MCP 回调，单次返回 `allow/deny`；会话级 Approval All 由 Bridge 的当前 Session Policy 逐次匹配并返回 allow，不修改全局 Claude 设置。
- Approval All 只覆盖当前 Host/Provider/Managed Session，绑定 Controller Lease epoch、到期时间和显式撤销；不能跨会话或变成永久自动批准。
- Surface 只能呈现 Provider 声明的 `availableDecisions`；缺少完整上下文或决策不受支持时 Fail Closed。

## 会话所有权与能力

| 所有权 | 来源 | 写能力 |
|--------|------|--------|
| Managed | Bridge 创建或显式导入的空闲会话 | 按 Adapter 能力开放 Prompt/Interrupt/Reject/Approve |
| Importable idle | 可发现、已持久化、确认非活动 | 只读，用户确认导入后转 Managed |
| Observed active | 外部客户端活动或所有权未知 | 永久只读，直到安全导入条件满足 |

每个实例保存 `adapterVersion / providerVersion / sourceKind / ownership / capabilities`。上游升级后先跑契约测试，能力未验证时自动降为只读，不用 PTY 注入或焦点粘贴补齐。

## 认证和安全边界

- Codex/Claude 凭据只存在电脑端原有认证存储中。
- Provider 接口只绑定 localhost；设备连接是独立的认证加密服务。
- 首次配对显示一次性六位码或二维码，使用成熟的 SRP6a/AES-GCM 应用层安全方案建立设备身份。
- 后续连接使用设备专属密钥、短期会话密钥、单调计数器和撤销列表。
- Wi-Fi 设备通道禁止明文 `ws://`；BLE 系统配对之上仍保留应用层认证加密与防重放。
- 固件不得请求或显示完整 API Key。
- 任务创建必须绑定允许的工作区白名单。
- 高风险审批必须呈现完整 Provider 上下文并使用独立二次确认；Watch 无法完整显示时才强制转电脑，不能把截断摘要当作批准依据。
- Reject、Approve Once 与 Approval All 都是有副作用命令：必须绑定审批 request/item/turn/session、Controller Lease 和去重记录，不得在 Ambiguous 状态自动重发。

## 建议实现顺序

1. Mock Provider：验证固件 UI 和事件协议。
2. Codex 非交互 Adapter：验证新任务、状态、结果、取消。
3. Codex App Server Adapter：增加 Managed 会话、只读发现和权限提示。
4. Claude Agent SDK Adapter：映射到同一统一事件模型。
5. Provider 能力协商：固件只显示当前 Provider 真正支持的动作。

实现顺序可以先接真实 Codex、再接真实 Claude，但 M0 起必须使用两个 Mock Adapter、双 Provider 会话模型和 macOS/Windows 构建测试，避免第一版实现形成单 Provider/单平台假设。

进入实现前先执行[M0 Provider 与安全 Gate](../product/m0-validation-gates.md)，完整理由见[对抗性问题调研与解决方案](adversarial-issues-research-and-solutions.md)。
