# 产品决策记录

更新日期：2026-08-17

## 已确认

| 决策 | 状态 | 原因 |
|------|------|------|
| 目标硬件为 M5Stack StopWatch C152 | 已确认 | 用户指定且官方资料已核验 |
| 产品连接 Codex/Claude，用于 Vibe Coding | 已确认 | 用户目标 |
| 建立本地资料与索引 | 已完成 | 便于后续持续研究和实现 |
| 使用电脑端 Bridge | 方案级确认 | 保护凭据并访问本地项目和 Agent |
| 固件使用统一 Provider 协议 | 方案级确认 | 避免绑定 Codex/Claude 私有事件格式 |
| Wi-Fi 与 BLE 都是一等连接方式 | 已确认 | 企业 Wi-Fi 限制、弱网与低功耗场景需要本地回退 |
| macOS 与 Windows 同等支持 | 已确认 | 个人电脑与受限企业环境的电脑常分别是 macOS 与 Windows |
| Codex/Claude 可并行且可显式切换 | 已确认 | 多 Agent 工作流不能由当前焦点窗口隐式决定路由 |
| Codex 蓝点、Claude 橙点 | 已确认 | 快速识别通知来源；状态另用图形/动画/振动编码 |
| ASR、词典和指令整理为核心能力 | 已确认 | 语音输入不是逐字转写，而要产生可审阅的清晰任务 |
| 完整架构、分阶段实施 | 已确认 | 阶段交付不能用短期 workaround 破坏长期能力 |
| 预留 Codex Pets 兼容表现层 | 已确认（Nice to have） | 将来可在 StopWatch 显示宠物 |
| Bridge Core + Surface Adapter | 方案级确认 | 借鉴多 Surface 项目，保证硬件/桌面 UI 可独立演进且 Bridge 故障不影响 Agent |
| 多主机 Profile | 方案级确认 | 个人 Mac 与企业 Windows 需要明确选择，避免误投 |
| Attention Queue | 方案级确认 | 多任务通知必须排队、去重、抑制和同步确认 |
| 可靠 Outbox + Controller Lease | 方案级确认 | 弱网恢复不能重复命令，多控制端不能争抢会话 |
| Recall 与 Interrupt 分离 | 方案级确认 | Provider 接收前可撤回，接收后中断不能伪装成回滚 |
| Web Simulator + 串口自检 + HIL + Release Manifest | 方案级确认 | 借鉴成熟固件项目的可测试和可恢复交付方式 |
| 固件 App Shell | 方案级确认 | Coding、Budget、Pet/Clock、Settings 独立演进并保留设备基础功能 |
| Managed/Importable/Observed 会话所有权 | 对抗性审查修订 | 官方支持持久会话恢复，但未定义并发接管活动外部会话；所有权未知时必须只读 |
| 可对账投递 + Ambiguous | 对抗性审查修订 | 上游无幂等键时端到端 Exactly once 不成立，崩溃边界不能猜测或盲目重发 |
| Watch 首版支持 Reject/Interrupt/Approve/Approval All | 用户最终确认 | Approval All 限当前 Managed 会话，绑定 Lease/过期/撤销并遵循 Provider 官方可用决策 |
| 生产安全基线 | 对抗性审查修订 | Secure Boot v2、Flash Encryption、加密 NVS、签名 OTA、回滚与 anti-rollback 缺一不可 |
| BLE 音频按 Capability Gate 开放 | 对抗性审查修订 | Wi-Fi/BLE 共用 RF，桌面 MTU/吞吐不恒定；状态/控制是保证项，音频必须实测 |
| Lease 不依赖系统焦点 | 对抗性审查修订 | 前台窗口和最近输入无法证明具体 Agent 会话的写所有权 |
| 四态仅用于表现层 | 对抗性审查修订 | 连接、执行、结果、注意力、投递和所有权必须保持正交，避免假状态 |
| M0 通过后才冻结协议 | 对抗性审查修订 | Provider、BLE、ASR、安全和功耗均有未验证的 P0 假设 |
| 活跃窗口投递为听写通道，不是路由通道 | 实测后新增 | 见下方「焦点投递与既有决策的边界」 |
| Claude 不做会话级注入 | 实测后修订 | 无受支持的入站通道；仅有的通道是 daemon 内部 socket，无兼容性承诺 |
| 资源按需分配，不预留不驻留 | 用户确认 | 见下方「传输资源的分配原则」 |

### 焦点投递与既有决策的边界

新增的「活跃窗口投递」与两条既有决策表面冲突，此处明确边界，避免后来者读到矛盾：

- 「Lease 不依赖系统焦点」
- 「Codex/Claude 可并行且可显式切换……不能由当前焦点窗口隐式决定路由」

**这两条继续完全有效，适用于所有 Provider 动作**：会话输入、Approve、Reject、Interrupt。它们的原始理由——前台窗口无法证明对某个 Agent 会话的写所有权——没有被推翻。Codex 的会话定向仍然走 App Server，仍然受 lease 与所有权模型约束。

**活跃窗口投递不属于上述范畴，因为它不路由、不主张所有权、也不提交**。它把文本落进光标所在的输入框，等价于听写，随后由键盘前的人决定是否发送。没有 Agent 会话被写入，没有动作被执行。

使它成立的三条硬约束是设计的承重结构，不是可选优化：

1. **绝不合成回车。** 一旦自动提交，「落错窗口」就会退化成原决策所担心的误路由。
2. **投递前显示目标窗口。** 手表先显示 `→ <窗口>`，路由由用户可见地选定，不是隐式发生。
3. **焦点变更即拒绝。** `paste` 携带预期 bundleId，不匹配则拒绝并指明焦点所在，绝不改投。

去掉任何一条，原对抗性审查的结论就重新成立，该功能必须一并回退。

**Claude 为何不做会话级注入**：`claude --print --resume` 不是向运行中的会话输入，而是新起进程重放磁盘 transcript，文字不会出现在用户可见的窗口。实测确认 daemon 托管的 background agent 确有 PTY socket（`/tmp/cc-daemon-<uid>/<instance>/pty/<short>.sock`），交互式会话亦有 `peerProtocol` 与配套密钥，但均为内部实现：路径含 uid 与实例哈希、nonce 认证、版本戳。三台机器各自升级 Claude Code，任一次都可能静默失效，因此明确不采用。

## 建议默认，等待用户确认

| 事项 | 建议 | 影响 |
|------|------|------|
| 实现顺序 | 功能可 Codex → Claude，但 Mock/协议/CI 从 M0 双 Provider | 降低单次集成风险且不牺牲双 Provider 架构 |
| 连接策略 | Auto：Wi-Fi/BLE 按能力和功耗选择，USB 恢复 | 两种无线链路均完成正式验收 |
| MVP 核心 | 状态、通知、语音、发送、取消 | 形成最小完整闭环 |
| 审批交互 | Approve Once 显示完整上下文；Approval All 独立危险样式并物理长按二次确认 | 满足首版完整控制要求，同时让作用域和风险可见 |
| 指令整理默认 | Clean；长语音建议 Structured | 保留原意并提高编码指令质量 |
| 初版形态 | 可佩戴 + 桌面底座设计目标 | 同时覆盖续航、抬腕与近场麦克风体验 |
| 主机槽 | 默认 3 个 Profile | 覆盖个人 Mac、企业 Windows 和测试/备用主机，设备仅存非敏感身份 |
| 通知策略 | 你的回合队列 + 穿越阈值 + 冷却 | 避免多 Agent 振动风暴和重复提醒 |
| Budget 数据 | Stale-while-error | 读取失败保留最后好值并显示新鲜度，不误显示 0 |
| 连续语音/TTS | 默认关闭、显式启用 | 控制隐私、误唤醒、回声与续航风险 |

## 待决策

- 是否需要离开同一局域网后远程使用。
- 首轮本地 ASR 与云 ASR 分别选择哪个实现作为验收基准。
- 是否需要用量/额度功能进入 MVP。
- 是否采用官方出厂固件 App 模式，保留闹钟/秒表等内置应用。
- 顶部显式 Provider/Host Selector 的具体视觉和确认手势。
- 可佩戴与桌面底座两个形态的优先级和目标使用时长。
- 发送缓冲默认 0.8、1.0 还是 1.5 秒。
- 是否需要 M2 就开放多主机聚合，还是先做明确 Host 切换。


## 传输资源的分配原则

**默认 Wi-Fi；失败时才降级启动 BLE；不常驻、不预留用不上的资源。**

排查 BLE 无法启动时曾提出三个方向，用户明确只接受第一个：

| 方向 | 结论 |
|---|---|
| 调低 `CONFIG_SPIRAM_MALLOC_ALWAYSINTERNAL`，把中等分配引向 PSRAM | **采纳** |
| 开机时预留 47 KB 内部块给 BLE | 否决 |
| 开机即常驻启动 BLE | 否决 |

后两者都是「先攥住资源以备不时之需」，与按需分配相悖：BLE 是回退路径，大多数时候用不到，为它长期占住内部 RAM 或常驻控制器，代价由每一次正常使用承担。

**这条原则不只针对 BLE**，后续任何「先占住以免不够用」的方案都应先按此检验。正确的方向是让分配策略适配实际需要——把不需要内部 RAM 的东西挪走，而不是给某个特定用途划地盘。


## 未文档化 ≠ 不可用：先取证，再决定

`desktop.session.focus` 曾长期以"官方无稳定入口"搁置。实际探测后结论是**两个 Provider 完全不同**：

- Codex 有可用入口，且 `codex://threads/<id>` 是**应用自己生成**的链接（「复制链接」写的就是它），属于已发布但未文档化；
- Claude Desktop 确实没有——id 校验、Statsig 门控、路由都对不上，三种形式实测全部失败。

两个答案都来自证据，而不是来自那条政策。**判据是"这个入口是不是应用自己产生并对外发布的"**，而不是"官方文档里有没有写"：

| 类别 | 处理 |
|---|---|
| 应用自身生成并对外发布（复制链接、分享链接、handoff 模板） | 可用 |
| 猜测的 scheme、窗口标题匹配、坐标点击 | 仍然禁止 |

"不得猜测未公开入口"是**取证的理由，不是拒答的理由**。


## 用永不成立的条件做守卫，等于把功能关死

`desktop.session.focus` 的三道门里有两道属于同一类错误：

- 要求 `ownership === "managed"`，而 Provider 发现只产 `observed`/`importable`；
- 要求 `connectivity === "online"`，而 Codex 把每个未被 App Server 加载的 thread 都报成 `stale`（实测 17/17）。

两者都是拿一个**在真实数据上永远为假**的条件去守一个非副作用操作。这类缺陷不会报错，只会安静地什么都不做，因而极难被发现。

**新增守卫时必须先回答：真实数据里这个条件成立的比例是多少？**若答不上来，就先量一遍再写。另参见「资源按需分配」——同属"设计意图与真实运行状态脱节"。


## 先读响应体，再解释状态码

Claude 用量为空被误诊了一轮：`403` + token scope 里没有 `usage` 字样 → 判为权限不足 → 让用户去换 setup-token → 401。

真正的证据一直在响应体里，而 `fetchClaudeOAuthUsage` 的 `if (!response.ok) throw new Error(...status)` **从不读它**：

```
{ "error": { "type": "forbidden", "message": "Request not allowed" } }
```

这是网络层的拒绝响应（所在网络要求经 HTTP 代理出站，而请求是直连发出的），不是权限响应。三个线索本应更早收敛：去掉 beta / UA 后仍是同样的 403；相邻的 `/api/oauth/profile` 也是同样的 403（scope 问题不该整片端点一起拒）；改为经代理发出后立刻 200。

**状态码只说明"被拒"，不说明"为何被拒"。** 排查外部 HTTP 失败时，先把响应体取出来看，再形成假设——否则很容易把网络层问题当成权限层问题，并据此让用户做无关的操作。

## `npm run` 与 `tools/vibecoding.sh` 对网络脚本不等价

在需要 HTTP 代理的网络环境下要注意：Node 的 `fetch()` 默认不读取 `HTTP(S)_PROXY` 等代理环境变量，除非 `NODE_USE_ENV_PROXY=1`；该变量在**进程启动时**读取，代码内部设置无效。因此它只能由启动脚本导出，这正是 `tools/vibecoding.sh` 存在的原因之一（另一半是无代理变量时读取系统代理）。

因此 `tools/vibecoding.sh` 提供 `HTTPS_PROXY` 支持。后果：`npm run bridge:start` 与 `tools/vibecoding.sh bridge:start` 在需要代理的网络下行为不同，且差异表现为 **403，看起来完全像凭据/权限问题**。任何访问 api.anthropic.com 的脚本（`bridge:start`、`smoke:claude-usage`、`bridge:claude-usage-config`）都必须经由该脚本启动。


## 跨语言规范化：浮点必须在源头量化

协议要求 Bridge（JavaScript）与固件（ArduinoJson）对同一 payload 产出**逐字节相同**的规范 JSON——信封声明 `payloadLength`，设备重新计算后比对，不等就整包拒绝。

字符串、整数、对象键序都能可靠对齐；**浮点不能**。JS 使用最短往返表示，`1 - 0.91` 打印为 `0.08999999999999997`，ArduinoJson 打印 `0.09`，相差 15 字节，于是每一个快照在两条传输上同时被拒。

**因此任何进入快照的浮点都必须在投影边界量化**（当前为两位小数，正好是 466px 弧的显示精度）。新增浮点字段时，回归测试会以「规范 JSON 中不得出现 4 位以上小数」拦截。

这类缺陷的隐蔽之处在于：上游完全正确，错误只在两个实现的**格式差异**中产生，而失败表现是"设备连不上"，与数据毫无关联。定位手段是把两边的规范化器并排跑同一份输入对拍。

## 2026-08-30：删除独立长期授权（setup-token）这条凭据路径

`claude setup-token` 生成的 grant **不可能**用于订阅用量端点。实测两份 grant 的 scope：

- Keychain `Claude Code-credentials`：`user:file_upload, user:inference, user:mcp_servers, user:profile, user:sessions:claude_code`
- setup-token：不含 `user:profile`

而 `GET /api/oauth/usage` 要求 `user:profile`，所以 setup-token 只会返回
`403 OAuth token does not meet scope requirement user:profile`。这与未经代理、被网络层拒绝时的
`403 Request not allowed` 是两种不同的 403，曾被混为一谈并来回误导过两轮。

因此删除：`bridge:claude-usage-config` 工具、`claude-usage-config-cli.ts`、
`defaultClaudeUsageTokenPath()`、`CLAUDE_CODE_OAUTH_TOKEN` 环境变量分支，以及
`~/Library/Application Support/VibeCoding/claude-usage-token` 文件来源。
凭据来源只剩 Keychain 与 `~/.claude/.credentials.json`。

**Claude Desktop 登录不产生可用的 OAuth grant。** 桌面端走 claude.ai 会话（`Claude Safe
Storage` 加密的 cookie），不写 Keychain；`Claude Code-credentials-6236b471` 只存 MCP
OAuth 状态。唯一带 `user:profile` 的 access token 由**终端 CLI** 持有，且只有真实 API
调用会刷新它——实测 `claude auth status` 不刷新，`claude -p` 刷新（过期 8.4h → 有效 8.0h），
`claude auth` 也没有 refresh 子命令。所以"桌面端在正常使用 ⇒ 存在有效 token"不成立。
