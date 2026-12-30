# 对抗性问题调研与解决方案

更新日期：2026-08-09

## 结论

方案可以进入 M0 技术验证，但不能直接进入协议冻结或完整功能开发。P0 问题的正确处理方式不是增加临时兼容代码，而是缩小未被官方接口证明的承诺、把不确定能力做成显式 Capability，并用跨平台真机数据决定是否过门。

推荐架构保持不变：StopWatch 是安全、轻量的 Surface，Bridge Core 是本地产品内核，Codex/Claude 由 Provider Adapter 隔离。需要修订的是会话所有权、投递语义、安全基线、语音确认、BLE 音频、控制权和可量测目标。

## 1. Provider 是否能附着并控制已有会话

### 证据与结论

- [Codex App Server](https://developers.openai.com/codex/app-server)可列出 `cli`、`vscode`、`appServer` 等来源的持久线程，支持 `thread/read`、`thread/resume`、`turn/start` 和 `turn/interrupt`。
- [Codex SDK](https://developers.openai.com/codex/sdk)与[非交互模式](https://developers.openai.com/codex/noninteractive)均支持按 thread/session ID 恢复。
- [Claude Code CLI](https://docs.anthropic.com/en/docs/claude-code/cli-usage)支持 `--resume`、`--continue`、`stream-json` 和权限模式。
- 这些资料证明“按 ID 恢复持久会话”，没有定义两个客户端并发控制同一活动会话时的所有权、事件订阅和冲突仲裁。

因此不能承诺无条件接管一个正在 Codex App、VS Code、Claude REPL 或 WSL 终端中执行的会话。

### 解决方案

将会话接入固定为三类：

| 类型 | 定义 | 允许能力 |
|------|------|----------|
| Managed | Bridge 创建或已显式导入并取得所有权 | 读状态、发送、Interrupt、权限提示；具体以 Adapter 能力为准 |
| Importable idle | 可发现、已持久化且确认不在活动执行 | 只读预览；用户确认后恢复为 Managed |
| Observed active | 由外部客户端活动控制或所有权未知 | 只读状态与通知，不发送、不取消、不审批 |

Bridge 保存 `providerSessionId + sourceKind + ownership + capabilityVersion`，Surface 只显示该实例真实支持的动作。禁止用“当前焦点粘贴”、PTY 键盘注入或桌面宏假装成正式接入。

Bridge UI/Shell 崩溃必须不影响 Provider Runner。Bridge Core 崩溃后可以恢复持久状态，但只有上游支持重连时才承诺保留在途运行；否则会话进入 `execution_unknown`，完成对账前禁止继续写入。

### M0 门槛

在 macOS、Windows 原生、Git Bash、WSL 2 上分别验证：创建、列出、读、空闲恢复、活动并发、Interrupt、进程崩溃和版本变化。只有实测通过的格子进入 Capability Matrix；未通过的格子保持只读。

## 2. “Exactly once”与断电边界

### 问题

本地 `requestId` 只能在 Bridge 收到请求后去重。若 Bridge 已把 Prompt 交给 Provider、但在写入 ACK 前崩溃，重启后无法仅凭本地状态判断是否已经执行。上游没有幂等键时，端到端 Exactly once 不成立。

### 解决方案

把产品承诺改为“可对账投递 + 歧义显式暴露”：

```text
Draft → Queued → Dispatching → Accepted → Running → Terminal
                    └────────→ Ambiguous
```

- Dispatch 前先写 WAL，记录 requestId、目标、内容哈希、Lease epoch 和风险等级。
- 只有拿到 Provider turn/message ID 才进入 `Accepted`。
- 崩溃发生在 `Dispatching` 时进入 `Ambiguous`，有副作用的命令绝不自动重发。
- 优先用 Provider 历史、turn ID、事件游标和内容哈希对账；能证明未接收才允许重试。
- 无法证明时由用户在电脑端选择“视为已发送”或“再次发送”，并清楚提示重复风险。
- Recall 只适用于 Dispatch 前；Accepted 后只能 Interrupt，不能声称回滚。

### M0 门槛

在 WAL 写入前后、Provider 调用前后、ACK 前后逐点注入崩溃。发布要求重复副作用为零，所有无法判定的边界都显示 `Ambiguous`，不得误报成功或失败。

## 3. 安全、配对、批准和 OTA

### 证据与结论

- OpenAI 要求 App Server 的非本地连接使用带认证的 TLS；明文 WebSocket 仅用于 localhost/SSH 转发。设备不应直接连接 App Server。
- [ESP32-S3 Secure Boot v2](https://docs.espressif.com/projects/esp-idf/en/stable/esp32s3/security/secure-boot-v2.html)使用 RSA-PSS 验证 Bootloader、应用和 OTA 镜像。
- [ESP-IDF Security Overview](https://docs.espressif.com/projects/esp-idf/en/latest/esp32s3/security/security.html)区分 OTA 功能回滚与 anti-rollback，并建议加密 NVS 中的 Wi-Fi 凭据。
- [Protocomm Security 2](https://docs.espressif.com/projects/esp-idf/en/v5.1/esp32s3/api-reference/provisioning/protocomm.html)提供 SRP6a 与 AES-GCM，可复用成熟原语，不必自创握手。

### 解决方案

1. Bridge 到 Provider 仅限 localhost/进程内通道；Watch 到 Bridge 的 Wi-Fi 禁止明文 `ws://`。
2. 首次配对使用显示确认的短码/二维码和 Protocomm Security 2；后续逻辑消息带认证加密、单调计数器、防重放与协议版本绑定。
3. Provider、ASR 凭据只在 Host；设备只保存设备身份、Host 公钥和撤销信息，使用 HMAC 保护的 NVS Encryption。
4. 删除含糊的 `approval.approve_safe`，改为 Provider 可验证的 `approve_once` 与 `approve_for_session`。用户最终确认首版 Watch 支持两者；会话级批准必须限定当前 Managed Session、绑定 Lease/到期/撤销，并显示 Provider 原始上下文。
5. Release 使用 Secure Boot v2、Flash Encryption Release Mode、签名 OTA、A/B 首启自检回滚和 anti-rollback。SHA-256 仅作为传输完整性检查。
6. 开发样机不烧不可逆生产 eFuse；生产锁定样机单独管理。先演练密钥备份、轮换、撤销、USB 恢复受限和 OTA 救援流程。

### M0 门槛

完成 Threat Model、密钥生命周期、丢失设备撤销、重放/降级/伪造 Host 测试，以及开发/生产两条烧录流程。安全设计未通过前，不能开放写操作给无线设备。

## 4. 语音整理是否改变原意

### 问题

仅在手表显示整理稿摘要，用户无法验证长 Prompt 是否被 Refiner 改变。WER 很低也不代表路径、版本、数字、否定词和破坏性动作正确。

### 解决方案

建立确定性的 Protected Token 层：路径、分支、数字、版本、命令、代码标识符、否定词、删除/发布等风险动词都带来源跨度。Refiner 输出后进行差异检查；新增事实、否定极性变化、Protected Token 丢失或替换都会升级风险，不能静默发送。

按审阅负担分级：

| 等级 | 条件 | Watch 行为 |
|------|------|------------|
| A | 全文可在不超过 2 个分页内显示，无未决低置信度和高风险 Token | 显示全文、目标和差异后可确认 |
| B | 3–8 页、Structured 整理或存在重要改写 | 可逐页查看 Raw/Clean 和差异；默认建议电脑复核 |
| C | 路由不明、语义冲突、破坏性意图、Protected Token 不一致或内容更长 | Watch 禁止发送，必须电脑复核或重录 |

页数按实际字体和布局计算，不按固定字符数猜测。任何等级都必须显示 Host、Provider、Session 和模式；切换目标后重新确认。

### M0 门槛

先建立至少 300 条语音基准集，M2 发布前扩至至少 1,000 条，覆盖普通话、中英混说、项目词典、路径/标识符、数字/版本、否定和破坏性指令。发布样本中语义反转、Protected Token 静默损坏和误路由必须为零；发生时必须阻断而不是猜测。

## 5. BLE 音频与 450 mAh 电池

### 证据与结论

- 16 kHz/16-bit/mono PCM 是 256 kbit/s，未计 GATT 开销。
- [ESP32-S3 RF Coexistence](https://docs.espressif.com/projects/esp-idf/en/v5.0/esp32s3/api-guides/coexist.html)说明 Wi-Fi 与 BLE 共享唯一 2.4 GHz RF，以时分复用运行。
- macOS 的[最大单次特征写入长度](https://developer.apple.com/documentation/corebluetooth/cbperipheral/maximumwritevaluelength%28for%3A%29)和 Windows 的[最大 PDU](https://learn.microsoft.com/en-us/uwp/api/windows.devices.bluetooth.genericattributeprofile.gattsession.maxpdusize)是运行时能力，不是固定跨设备吞吐保证。
- StopWatch 只有 450 mAh。芯片级 BLE 省电数字不包含 AMOLED、音频、PMIC 和整板负载。

### 解决方案

- BLE 无条件保证状态、控制、配置和通知；BLE 音频是必须通过真机门槛才能启用的协商能力。
- PTT 音频先写 PSRAM Ring Buffer，边采集边编码；不把原始音频反复写 Flash。
- M0 同时比较 PCM、IMA ADPCM 与一个高压缩 Codec 候选的识别质量、CPU、内存、时延和能耗。Codec 由数据选择。
- Wi-Fi 适合实时流；BLE 默认 Store-and-forward，并使用 Credit-based 应用流控、分片校验、断点续传和硬时长上限。
- 音频上传时只允许一个高流量数据面；另一无线只维持必要控制或暂时休眠，不追求伪“双活”。
- 若 macOS/Windows 任一平台达不到门槛，不能宣称“BLE 语音完成”；需要重新选择 Codec、提高电池/硬件能力或调整产品承诺，不能用焦点粘贴等宏兜底。

### M0 门槛

30 秒语音在至少两台 Mac、两台 Windows/蓝牙适配器上连续运行 100 次：上传成功率 ≥99.5%，BLE 松键到预览 P95 ≤12 秒，Wi-Fi P95 ≤5 秒，静默音频损坏为零，关键 Token 准确率相对 USB/WAV 基准下降不超过 5 个百分点。阈值是产品目标，需由样机数据确认或修订。

## 6. Controller Lease 与本地输入检测

### 证据与结论

[macOS frontmostApplication](https://developer.apple.com/documentation/appkit/nsworkspace/frontmostapplication)和 Windows [GetForegroundWindow](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-getforegroundwindow)只能识别前台应用/窗口；[GetLastInputInfo](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-getlastinputinfo)还是会话级、非单调信息。它们不能证明用户正在操作哪个 Agent 会话。

### 解决方案

- Lease 是 Bridge Core 中的原子写权限，不依赖焦点：`host + provider + session + holder + epoch + expiresAt`。
- 每个 Watch 写命令携带 `leaseEpoch`；电脑点击“Take control”、使用全局热键或会话开始新本地输入时，Bridge 增加 epoch，旧命令立即 Fail Closed。
- 只有 Managed 会话能申请写 Lease；Observed 会话永久只读。
- OS 焦点/输入存在性只形成带置信度的 `presenceHint`，用于延迟低优先级通知，不用于授权、撤销或阻止关键提醒。
- Needs input、Blocked、安全与投递歧义通知永不因 presenceHint 被完全抑制。

## 7. 交互与手势过载

### 解决方案

冻结全局交互语法，而不是给每个页面单独发明手势：

- 一个可编程键全局长按为 PTT；锁屏、升级、恢复模式除外。
- 另一可编程键短按为确认/ACK，长按为返回；破坏性动作不能绑定单击。
- 左右滑只切当前 Provider 内会话；上滑只进 Inbox；下滑只进 Dashboard。
- Provider 与 Host 必须从顶部显式 Selector 切换并二次显示目标，不使用隐藏双击。
- Action Layer 中只放 Voice、Interrupt、Reject、Open on Computer、Snooze；每个页面最多一个主动作。
- Touch 不执行 Approve、删除、发布或恢复出厂；系统级破坏操作需要电脑端或物理组合键长按。

M0 在 466×466 Simulator 与真机上完成 10 名目标用户的任务测试。误路由、误触发 Interrupt/Reject 必须为零；盲操作 PTT 成功率、主机/Provider 识别率和单手操作时间作为量化指标。

## 8. 状态模型过度压缩

### 解决方案

不再把所有状态塞进四态。底层保存正交维度：

```text
connectivity: online | stale | offline
execution: idle | starting | running | waiting | terminal
outcome: none | success | cancelled | error
attention: none | needs_user | needs_approval | blocked
delivery: draft | queued | dispatching | accepted | ambiguous | failed
ownership: managed | importable | observed
```

四态只用于 Pet/环境动画。Agent 卡片始终可显示连接、新鲜度、结果、投递和所有权徽标。`cancelled` 不能等同“成功完成”，`offline` 不能等同“任务阻塞”。

## 9. Attention Presence 误抑制

关键通知采用“视觉未读永不抑制、声音/振动可延迟”的规则。只有 Ready 和重复提醒可以因高置信 presenceHint 暂缓；Needs input、Blocked、权限、安全和 Ambiguous 必须立即进入 Inbox，静音时段也保留可见提示。每次抑制都记录原因和到期时间。

## 10. 续航没有数值目标

450 mAh 以 20% 余量折算为 360 mAh 可用预算，先采用以下工程门槛：

| 模式 | 工作负载 | 初始目标 |
|------|----------|----------|
| Workday Mixed | 10 小时；45 分钟交互亮屏、30×20 秒 PTT、30 条通知、BLE 常规连接、按需 Wi-Fi | 平均 ≤36 mA，结束仍保留约 20% 标称容量 |
| Notification Standby | 熄屏、BLE 通知、每小时 2 条事件 | 24 小时，平均 ≤15 mA |
| Deep Sleep | RTC/按键唤醒，不维持在线 | 72 小时，平均 ≤5 mA |

这些是可否决的产品目标，不是当前硬件已达成的宣称。必须记录整机电流、温度、电池健康、屏幕亮度、无线模式和测试脚本。若 Workday Mixed 无法达到，需优先关闭常亮/高帧动画、修改连接策略；仍不达标则应调整电池或形态，而不是隐藏真实续航。

## 11. Budget 数据不稳定

Budget 从核心协议中隔离为 Experimental Presentation Adapter：

- 每个字段带 `source / observedAt / expiresAt / confidence`；不支持就显示 Unknown。
- 不从 Budget 触发任务控制、安全策略或自动切 Provider。
- 未公开 endpoint、页面抓取和私有文件解析不能作为发布依赖。
- 官方数据源变化只关闭对应卡片，不影响状态、语音和控制。

## 12. Bridge 故障透明性

“Bridge 关闭不影响原工作流”只适用于 Observed 外部会话；Bridge-managed 会话由本地 Provider Runner 驱动，不能无条件承诺 daemon 崩溃后在途任务仍活着。

解决方式是三进程职责：Desktop Shell 可随时重启；Bridge Core 保存 WAL/Projection；每个 Managed Provider Runner 独立运行并通过可重连 IPC 报告 session ID、turn ID 和状态。M0 分别测试 Shell 崩溃、Core 崩溃、Runner 崩溃和 Host 重启。无法恢复在途执行时明确标记 `execution_unknown/interrupted`，对账前禁止写入。

## 推荐的开发顺序

1. M0-A：双平台 Skeleton、Mock Provider、状态正交模型和 Simulator。
2. M0-B：Codex/Claude Capability Matrix 与 Managed/Observed 所有权 Spike。
3. M0-C：安全配对、WAL/Ambiguous、Lease 与故障注入。
4. M0-D：BLE/Wi-Fi 音频、ASR Protected Token 基准和整机功耗量测。
5. M0-E：真机交互、企业 Windows 能力探测和 Go/No-Go 评审。

只有 P0 门槛全部通过，才冻结逻辑协议并进入 M1。任何失败都必须形成明确的硬件、产品承诺或架构决策，不能用桌面宏、焦点粘贴、未签名 OTA或自动重发绕过。
