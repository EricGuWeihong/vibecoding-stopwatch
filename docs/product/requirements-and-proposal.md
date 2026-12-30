# StopWatch Vibe Coding 工具：需求与建议方案

文档状态：讨论稿 v0.4（对抗性审查修订）
更新日期：2026-08-09

## 1. 产品定义

StopWatch 是 Codex/Claude 的随身“任务驾驶舱”和语音控制器。它在不打开电脑窗口的情况下，提供多任务状态、分 Provider 通知、会话切换、语音指令整理与发送、取消/拒绝以及安全跳转电脑端等能力。

它不是微型 IDE，也不在 ESP32 上运行 Agent。Agent、项目、认证、ASR 和权限判断始终留在电脑端 Bridge。

## 2. 已确认的设计原则

1. **双传输是一等能力：** Wi-Fi 与 BLE 都必须可用；USB 用于开发、恢复和兜底。
2. **双平台同等支持：** macOS 与 Windows 从协议、架构、构建和测试阶段同时覆盖。
3. **双 Provider 并行：** Codex 与 Claude 可同时运行；用户始终能看出当前选中目标和其他 Provider 的未读事件。
4. **语音是核心输入：** ASR 不止转写，还要支持词典、上下文、指令整理、预览和可追溯的原文。
5. **完整设计、分阶段实现：** 阶段只决定交付顺序，不削弱长期协议、安全、续航和可扩展边界。
6. **宠物为可插拔表现层：** 统一状态模型可映射到 Codex Pets 语义，将来可显示合法持有的宠物素材。
7. **Bridge Core 才是产品内核：** StopWatch、桌面 Dashboard 和未来设备都是可替换 Surface；Bridge 停止时不影响 Codex/Claude 原本工作流。
8. **可靠性优先于“看起来已发送”：** 状态有来源和新鲜度，命令有回执和对账，通知有队列，控制权有 Lease。

## 3. 核心使用场景

- 用户同时在 Codex 和 Claude 中运行多个任务，设备聚合显示哪个任务正在运行、已完成、阻塞或等待输入。
- 用户在个人 Mac 与受限企业环境的 Windows 之间切换，StopWatch 保存多个 Host Profile，并明确显示当前控制哪台电脑。
- 企业访客网络常见的无线客户端隔离禁止设备互访，StopWatch 通过 BLE 直接连接 Windows Bridge，仍能收通知并完成语音输入。
- 用户按住说话，Bridge 先转写、应用项目词典，再整理成清晰的编码指令；用户确认后发送给明确选中的 Provider/会话。
- 设备待机时以低功耗方式保持通知能力；需要传输大量音频或 OTA 时再启用适合的高带宽链路。
- 未来把统一任务状态映射为宠物动作，但宠物不改变 Agent 行为和安全规则。
- 多个任务先后完成时通知进入“你的回合”队列，不互相覆盖，也不会形成连续振动风暴。

## 4. 功能需求

“目标阶段”是交付顺序，不代表后续能力可以在前期架构中缺席。

| ID | 需求 | 验收标准 | 目标阶段 |
|----|------|----------|----------|
| F-01 | 安全配对与撤销 | macOS/Windows 均可完成配对、自动重连、查看和撤销设备 | M1 |
| F-02 | Wi-Fi + BLE | 用户可选择 Auto/Wi-Fi/BLE；网络变化时不重复 Prompt、不丢关键状态 | M1–M2 |
| F-03 | 双 Provider 聚合 | Codex 与 Claude 可同时在线，事件归一后进入一个全局收件箱 | M2 |
| F-04 | Provider/会话切换 | 设备明确显示当前路由目标；切换不停止另一 Provider 的任务 | M2 |
| F-05 | 分色通知 | Codex 使用蓝色点、Claude 使用橙色点；另用图标、动画和振动表达状态 | M2 |
| F-06 | 实时状态 | 运行、等待输入、完成、阻塞、错误、取消在可用链路上及时同步 | M1 |
| F-07 | 按住说话 | 按下开始、松开结束；可见录音/上传/转写/整理/预览/发送状态 | M2 |
| F-08 | 可配置 ASR | 支持 ASR Adapter、语言、模型、端点和本地/云策略；凭据仅存电脑 | M2 |
| F-09 | 词典与热词 | 支持全局、Provider、项目三级词典及读音别名、正确拼写和禁替换项 | M2 |
| F-10 | 指令整理 | 同时保留原始转写和整理结果；支持原文、净化、结构化三种模式 | M2 |
| F-11 | 发送前确认 | 低置信度、含高风险意图或路由不明确时必须预览；可编辑/重录/取消 | M2 |
| F-12 | 完整审批控制 | 支持 Reject、Interrupt、Approve Once 和当前 Managed 会话的 Approval All；只执行 Provider 实际提供的决策 | M1–M3 |
| F-13 | 后台 Bridge | macOS/Windows 安装、开机启动、托盘、日志和诊断体验一致 | M3 |
| F-14 | 电源管理 | 具备 Active/Ambient/Standby/Deep Sleep 策略、功耗遥测和可复测续航档案 | M1–M4 |
| F-15 | OTA/恢复 | Wi-Fi/USB 可升级，失败可恢复；协议版本支持兼容协商 | M3 |
| F-16 | 宠物表现层 | 统一四态可驱动内置或用户授权 Sprite；没有宠物也不影响功能 | M4 |
| F-17 | 多主机档案 | 至少保存个人 Mac/企业 Windows；显示主机在线、最近连接和当前控制目标 | M1–M2 |
| F-18 | 注意力队列 | 多会话通知排队、去重、抑制、稍后提醒；ACK 在设备和桌面同步 | M1–M2 |
| F-19 | 事件与检查点 | 显示最近输入/回复摘要、Todo/检查点和数据新鲜度，不展示长代码 | M2 |
| F-20 | 可靠 Outbox | 草稿断线不丢；提交可对账；Cancel/Reject 等副作用命令不盲目重发 | M1–M2 |
| F-21 | 撤回与中断 | Bridge 未提交前可真正撤回；提交后只提供语义准确的 Interrupt | M2 |
| F-22 | Budget 页面 | 聚合额度、重置、Token/成本、阈值；失败保留最后好值并标 Stale | M3 |
| F-23 | App Shell | Coding、Budget、Settings、Clock/Pet 为独立模块；附件不存在不影响主功能 | M1–M4 |
| F-24 | 多控制端 Lease | Managed 会话的写操作由 Bridge epoch Lease 互斥；电脑显式夺权，系统焦点只作 UX 提示 | M2–M3 |
| F-25 | 诊断与可验证发布 | Web Simulator、串口自检、HIL、签名 Manifest、Secure Boot 和可回滚/防降级 OTA | M0–M3 |

## 5. 交互模型

### 5.1 主屏

- 中央显示当前会话的状态动画、摘要或宠物。
- 顶部明确显示当前路由目标：`Codex · 项目 · 会话` 或 `Claude · 项目 · 会话`。
- Codex 未读事件显示蓝点，Claude 未读事件显示橙点；两者可同时出现。
- 颜色不是唯一信号：运行用脉冲、等待输入用环形闪烁、完成用实心徽标、阻塞用警示图形，并匹配不同振动。
- 外圈显示运行时长、传输/录音进度或电池，不伪造 Agent 完成百分比。
- Host 徽标始终可见，避免用户在 Mac/Windows 之间误投指令；断线或数据过期明确显示 Offline/Stale。

### 5.2 信息架构

- 中央：Agent Carousel，显示当前 Host 的活动会话。
- 上滑：全局 Inbox/“你的回合”队列。
- 下滑：双 Provider Dashboard，显示 Budget、模型和任务检查点摘要。
- 长按中央角色或进入 App Shell：Pet/Clock/Settings 等环境页面。
- Action Layer：Voice、Prompt Template、Interrupt、Reject、Open on Computer、Snooze。

### 5.3 导航与按键

- 左右滑动：当前 Provider 内切换会话。
- Provider 与 Host 从始终可见的顶部 Selector 显式切换；切换后短振并要求目标确认，不使用隐藏双击。
- 按住语音键：录音；松开：进入 ASR 整理流程。
- 全局收件箱按 `Needs input > Blocked > Ready > Running` 排序，再按时间排序。
- 任何 Prompt 必须绑定 `provider + sessionId + projectId`，不能粘贴到“当前焦点窗口”。
- 主机切换必须经过 Host Picker 和明确确认，不能与普通会话滑动共用无提示手势。
- 音量、振动、亮度、静音时段、连接偏好和抬腕唤醒可在设备端修改并持久化。

### 5.4 语音确认

设备至少显示：Host、目标 Provider、项目、整理模式、Protected Token 差异和置信度。两页内可完整显示且无风险冲突的内容可在 Watch 确认；长内容、重要改写、破坏性意图或路由不明必须在电脑完整复核。用户可选择重录、切换到原文或打开电脑编辑。

确认后进入可配置的短暂发送缓冲，此时可真正撤回；Provider 已接收后按钮改为 Interrupt，不能将中断表述为回滚。

### 5.5 两种投递目标

审阅通过的文本有两个去向，能力与约束不同，设备上必须显示当前是哪一个：

| 目标 | 机制 | 能做什么 | 平台 |
|---|---|---|---|
| **Codex 会话** | App Server `thread/resume` + `turn/start` | 定向到指定会话；配合 task 列表切换会话做批准与回复 | 装有 Codex 的全部机器 |
| **活跃窗口** | 焦点窗口剪贴板投递 | 落入光标所在输入框，由用户自行发送 | macOS / Windows 全部机器 |

活跃窗口是唯一在三台机器上行为一致的通道：它不依赖任何 Provider API，因此同样适用于 Claude Desktop、终端里的 `claude` 以及编辑器。

**活跃窗口投递绝不合成回车。** 设备显示 `→ <窗口>`，投递请求携带该窗口标识，焦点若已改变则拒绝并指明当前焦点所在，绝不改投。理由与边界见[决策记录](decision-log.md)的「焦点投递与既有决策的边界」。

投递后回读焦点控件校验，结果为三态，但**设备上只呈现成功与失败两种**：

| 校验结果 | 含义 | 设备显示 |
|---|---|---|
| 已确认 | 回读确认文本已在控件中 | 成功 |
| 无法确认 | 该应用不向无障碍接口暴露文本（Electron 常见，如 Claude Desktop） | 成功 |
| 确未落地 | 回读确认文本不在控件中 | 失败并给出建议 |

「无法确认」按成功处理是刻意的：Claude Desktop 这类应用会**恒为**该状态，若单列一种显示，用户在最常见的路径上永远看到「未确认」，正好违背「正常路径不刷屏、只在故障时给清晰信息」的要求。三态完整保留在 Bridge 日志中供诊断。

回读只输出布尔值，绝不输出控件内容——该控件可能是他人文档或密码框。

## 6. 推荐系统架构

```mermaid
flowchart LR
    SW["StopWatch Surface"] <--> TP["传输层：Wi-Fi / BLE / USB"]
    UI["Desktop / Web Simulator Surface"] <--> CORE["Bridge Core"]
    TP <--> CORE
    CORE <--> ES["Event Store / Snapshot / Outbox"]
    CORE <--> AT["Attention Engine / Controller Lease"]
    CORE <--> CX["Codex Adapter"]
    CORE <--> CL["Claude Adapter"]
    CORE <--> VP["Voice Pipeline：ASR / 词典 / 整理 / 审阅"]
    CORE --> PR["Presentation：通知 / Budget / Pet Renderer"]
    CORE --> AW["Active Window Input：平台 helper"]
    CX <--> CA["Codex App Server / SDK"]
    CL <--> CC["Claude CLI：会话发现 / 审批 Hook（只读）"]
    AW --> OS["焦点窗口：Claude Desktop / 终端 / 编辑器"]
```

输入有两条路径且能力不同：Codex 经 App Server 定向到指定会话；其余一切经平台 helper 投递到焦点窗口。Claude Adapter 只做会话发现与审批，不做输入注入。

核心约束：

- **Bridge Core 与平台无关。** 蓝牙、凭据、通知、开机启动、进程发现和路径处理通过 macOS/Windows Platform Adapter 实现。
- **逻辑协议与传输无关。** 同一消息可装载于 WebSocket、BLE GATT 或 USB；固件不理解 Codex/Claude 原始事件。
- **能力协商。** 握手声明协议版本、最大帧、音频 Codec、OTA、屏幕资源和 Provider 动作，避免版本升级锁死。
- **单主链路。** 同时存在 Wi-Fi/BLE 时仅一个链路负责命令提交，另一条可待命；用请求 ID、序列号、ACK 和幂等规则避免重复执行。
- **Surface 可替换。** 设备只消费投影后的 Session Snapshot 和可用 Action；Web Simulator 与真机使用同一 Surface Contract。
- **原生事件优先。** App Server/SDK/Hook 优先，文件监视和 PTY 解析标记为降级来源；数据过期不伪装为实时。
- **所有权显式。** 会话分为 Managed、Importable idle 与 Observed active；只有 Managed 可写。Bridge 关闭不影响外部 Observed 工作流，Managed 在途执行是否存活取决于 Provider 重连能力，不能伪造承诺。

详见：

- [传输、跨平台 Bridge 与安全](../architecture/transport-and-bridge.md)
- [语音、ASR、词典与指令整理](../architecture/voice-and-asr.md)
- [状态、通知、宠物与续航](../architecture/state-pets-and-power.md)
- [可靠性、验证与发布](../architecture/reliability-testing-and-release.md)
- [社区项目功能矩阵](../research/community-feature-matrix.md)

## 7. 平台与 Provider 兼容要求

### macOS

- Bridge 原生运行，BLE 由 Core Bluetooth Adapter 接入。
- 凭据使用 Keychain，通知、开机启动和权限按 macOS 规则实现。
- Codex/Claude 的安装路径与版本必须可诊断，不能依赖用户 shell 的偶然环境。

### Windows

- Bridge 原生运行，BLE 由 Windows GATT Client Adapter 接入。
- 凭据使用 DPAPI/Credential Manager；安装器、托盘、开机启动与防火墙提示为正式交付内容。
- Provider 可运行在原生 Windows、Git Bash 或 WSL；Bridge 需要记录执行后端，并正确转换路径、工作目录、进程信号和换行符。
- 不允许仅在 WSL 内运行整个 Bridge，因为 Windows 原生蓝牙和托盘能力应由宿主 Platform Adapter 管理。

### Provider

- Codex 首选 App Server 做深度会话集成，SDK/非交互模式用于受控任务或兼容回退。
- Claude **不做会话级输入注入**。`--print --resume` 只是新起进程重放磁盘 transcript，文字不会进入用户可见的窗口；仅有的真实入站通道是 daemon 内部 socket，无兼容性承诺。Claude 会话在设备上保留查看与审批（Permission Hook），输入走活跃窗口投递。
- 每个 Adapter 暴露能力表，例如 `resume/cancel/approve/reject/usage`；设备只显示实际支持的动作。
- 会话接入分为 Managed、Importable idle 与 Observed active：Managed 才能写；空闲会话可在确认后导入；所有权未知或活动中的外部会话只读。

## 8. 语音与 ASR 设计

语音流水线固定分层：

1. 采集、VAD、降噪和音频完整性校验；
2. 可替换 ASR Adapter 生成带置信度/时间戳的原始转写；
3. 应用全局、Provider、项目词典，保护代码符号和专有名词；
4. 加入当前项目、会话和最近任务摘要等最小必要上下文；
5. 按 Raw/Clean/Structured 模式整理成指令；
6. 展示原文与整理结果的差异、路由目标和风险提示；
7. 用户确认后通过 Provider Adapter 发送，并保留可配置审计记录。

采集阶段增加最短录音、静音/RMS 门限、截断检测和设备侧 VAD/NS 技术验证。ASR/整理器自动回退只能发生在用户批准的隐私与成本档位内，不能静默把本地音频发送到云端。

Structured 模式建议生成：`目标 / 上下文 / 约束 / 验收标准 / 未决问题`。整理器不得添加用户未说过的事实；低置信度代码标识、路径、数字和破坏性意图必须要求确认。

## 9. 续航与可靠性

从 M0 就建立整机功耗预算。初始工程目标为 10 小时 Workday Mixed（平均不高于 36 mA）、24 小时 Notification Standby（不高于 15 mA）和 72 小时 Deep Sleep（不高于 5 mA）；这些是待真机否决/确认的门槛，不是已达成宣称。

- BLE 可承担低功耗在线、通知和控制；Wi-Fi 适合大数据、OTA 和条件允许时的实时语音。
- 企业网络受限时，BLE 仍须支持压缩或缓存语音上传；Codec 由握手协商。
- 只在按住说话时启用麦克风/音频链路；事件推送代替轮询。
- AMOLED 使用自动亮度、快速熄屏、静态像素漂移和烧屏保护。
- IMU 抬腕、环境模式、待机和深睡需可配置；Bridge 离线时设备不持续高频重连。
- 所有阶段都记录平均/峰值电流、重连成本、录音耗电、不同通知频率和 24 小时使用模型。
- 保留低亮 Ambient Clock，并使用 BLE Battery Service 让电脑显示设备电量；通知和 Budget 刷新按新鲜度/阈值限频。
- UI、音频、无线分离调度；UI 消费不可变快照，超预算时丢动画帧而不是追赶积压。

## 10. 安全与隐私

- Codex/Claude/ASR 凭据永不写入 StopWatch。
- BLE 首次配对复用成熟的 SRP6a/AES-GCM 应用层安全方案；Wi-Fi 禁止明文 `ws://`，使用设备专属身份与认证加密通道。
- 音频默认不长期保存；原始音频、原始转写、整理结果和审计日志分别设置保留期。
- Bridge 只允许已授权工作区，明确区分查看、补充指令、取消、拒绝和批准。
- 首版支持 Reject、Interrupt、Approve Once 和 Approval All。Approval All 精确限定为当前 Host/Provider/Managed Session，绑定 Lease epoch、到期时间并可立即撤销；不得解释为跨会话或永久关闭 Provider 权限系统。
- 每次 Approve 必须展示 Provider、Session、审批类别、命令/文件/网络目标和 Provider 原始可用决策；Approval All 使用独立危险样式和物理长按二次确认。无法展示完整上下文或上游不支持时 Fail Closed。
- 生产固件使用 Secure Boot v2、Flash Encryption、加密 NVS、签名 OTA、首启自检回滚与 anti-rollback；开发样机与烧写 eFuse 的生产样机分开管理。
- 传输切换、重连和重复 ACK 不得造成 Prompt 或取消命令重复执行。
- 写操作需要 Controller Lease；用户在电脑端主动输入时可夺回控制权，设备保留未发送草稿。

## 11. 宠物集成边界

Codex Pets 官方状态为 Running、Needs input、Ready、Blocked，适合作为本项目统一展示层的四个主语义。当前官方文档没有公布外部硬件状态同步 API，因此建议：

- Bridge 用自有统一状态驱动 Pet Renderer；
- 默认提供项目自有、许可证明确的像素宠物；
- 用户可在拥有合法权利时导入兼容 Sprite 并转换为 StopWatch 资源包；
- 不抓取 Codex App 私有数据、不依赖未公开文件格式、不宣称官方联动；
- 一旦官方未来提供接口，再新增 `CodexPetsAdapter`，不改设备协议。

## 12. 分阶段实施方案

### M0：证据门槛与可量测原型

- 先建立 Managed/Importable/Observed Provider Capability Matrix，不承诺并发接管活动外部会话。
- Mock Bridge 同时跑 macOS/Windows；验证 Wi-Fi/BLE 基本链路、企业策略探测和 Windows 原生/Git Bash/WSL 后端。
- 建立 WAL、`Ambiguous` 投递态、epoch Lease、正交状态模型和崩溃边界故障注入。
- 完成加密配对、Threat Model、开发/生产安全流程与签名 OTA 演练。
- 建立 BLE 音频、ASR Protected Token、整机功耗和圆屏交互的量化基线。
- 只有 P0 Gate 全部通过后，才冻结统一状态、命令、音频、能力协商和版本规则。

### M1：可靠连接与状态闭环

- 配对、撤销、Auto/Wi-Fi/BLE、快照与增量同步、幂等命令。
- Codex/Claude Mock Adapter 并行；真实 Codex Adapter 接入状态、通知和取消。
- macOS/Windows 安装与诊断骨架可用。
- 支持个人 Mac/企业 Windows Host Profile、Host Picker、事件游标和最后好值/Stale 显示。

### M2：双 Provider + 完整语音闭环

- 接入 Claude；支持并行任务、显式 Provider/会话切换和全局收件箱。
- ASR Adapter、三级词典、Raw/Clean/Structured、预览确认。
- Wi-Fi 实时音频完成验收；BLE 压缩/缓存音频只有在 M0 跨平台吞吐、质量和功耗 Gate 通过后进入正式能力。
- 完成注意力队列、可靠 Outbox、发送缓冲/Interrupt 和 Controller Lease。

### M3：桌面产品化与安全控制

- 托盘、开机启动、日志、自动更新、OTA、备份恢复。
- Provider 原生/WSL 执行矩阵、权限策略、审计与低风险操作研究。
- 长时间断线、切换、睡眠唤醒和升级兼容测试。
- 加入 Events/Todo、App Shell、签名 Release Manifest、HIL 和 24–72 小时故障注入；Budget 仅作为 Experimental Adapter，不成为核心依赖。

### M4：续航优化与宠物表现层

- 基于实测数据收敛功耗档位和用户可理解的续航估计。
- Pet Renderer、主题资源包、烧屏保护和资源 OTA。
- 评估官方 Codex Pets 是否出现可支持的公开接口。

## 13. 建议现在共同确认的选择

1. **主形态：** 建议按“可佩戴 + 桌面底座”设计；这会影响抬腕、常亮、麦克风距离和续航场景权重。
2. **ASR 默认组合：** 建议首个验收矩阵至少包含一个本地 ASR 和一个云 ASR，但架构不绑定供应商。
3. **指令整理默认模式：** 建议默认 Clean，长语音自动建议 Structured，但不静默发送。
4. **Provider 选择交互：** 建议始终可见的顶部 Selector + 明确确认，不使用隐藏双击或与会话滑动复用。
5. **审批边界：** 已确认首版支持 Reject/Interrupt/Approve/Approval All；Approval All 限当前 Managed 会话、可撤销且必须以 Provider 官方能力为准。

## 14. 已确认开发环境

- macOS 设备：macOS 26；Codex 使用 App。
- 受限企业环境设备：Windows 11，无管理员权限，可使用 BLE；Claude 使用 CLI。
- 已有 M5Stack StopWatch C152 真机。
- 使用环境允许通过 API 调用云 ASR；首个云端 Adapter 采用阿里云百炼 Fun-ASR Realtime。

完整整改与开工条件见[对抗性问题调研与解决方案](../research/adversarial-issues-research-and-solutions.md)和[M0 技术验证门槛](m0-validation-gates.md)。
