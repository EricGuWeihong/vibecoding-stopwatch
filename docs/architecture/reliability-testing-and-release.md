# 可靠性、验证与发布

更新日期：2026-08-09

## 1. 目标

保证弱网、双传输切换、多主机、多 Provider、休眠唤醒和版本升级时，用户看到的状态可解释、操作不会重复、语音草稿不会丢失。Bridge 失效不能影响 Codex/Claude 原本的工作方式。

## 2. 事件存储与恢复

Bridge Core 维护短期 Event Log 和可持久化 Snapshot：

```text
Provider Event → Normalize → Event Log → Session Projection
                                      ├→ Attention Engine
                                      ├→ Surface Snapshot/Delta
                                      └→ Audit/Diagnostics
```

- 每个 Host/Provider/Session 有单调递增事件游标。
- 设备重连时提交最后游标；Bridge 能补发时发送 Delta，否则发送完整 Snapshot。
- Snapshot 包含生成时间、数据来源和新鲜度；读取失败保留最后好值并标记 Stale，不显示为 0。
- Provider 原生生命周期/事件优先；文件监视和 PTY 解析是有来源标记的降级路径。

## 3. Outbox 与重试规则

| 动作类型 | 示例 | 断线策略 |
|----------|------|----------|
| 只读/可重复 | 获取快照、刷新状态 | 自动重试 |
| 草稿 | 未确认的语音整理稿 | 本地保存，不自动发送 |
| 可对账提交 | 带 requestId 的已确认 Prompt | 查询 Bridge/Provider 收执；只有证明未接收才重发，未知则 Ambiguous |
| 状态相关副作用 | Cancel/Reject | 先读取当前任务状态，再决定是否仍适用 |
| 高风险副作用 | Approve/发布/删除 | 不自动重发；重新取得完整上下文后在 Watch 或电脑重新确认 |

设备显示 `Queued / Dispatching / Accepted / Ambiguous / Failed / Needs review`，不能把“已进入 Outbox”显示为“Agent 已收到”。

Bridge 在 Dispatch 前写 WAL。只有获得 Provider turn/message ID 才标记 Accepted；若在 Provider 调用与 ACK 持久化之间崩溃，必须进入 Ambiguous。有副作用的命令绝不从 Ambiguous 自动重发。

## 4. 发送缓冲、撤回与中断

- 用户确认后可配置 0.8–1.5 秒发送缓冲，在 Bridge 尚未提交给 Provider 时可真正撤回。
- Provider 已确认接收后，UI 将动作改名为 `Interrupt`；中断只停止后续运行，不宣称回滚已经产生的文件或命令副作用。
- 每个提交回执包含 Provider/Session/Project、requestId 和接收时间。
- 断线发生在发送边界时，必须通过 Provider ID、事件游标和内容哈希对账；无法证明时显示 Ambiguous，禁止猜测成功或失败。

## 5. Attention Engine

通知对象不是瞬时 Toast，而是需要处理的 Attention Item：

```text
id, host, provider, session, priority, reason,
createdAt, dedupeKey, acknowledged, snoozedUntil
```

规则：

- 多个完成/等待输入事件排队，不互相覆盖。
- 同一会话相同原因在冷却窗口内去重；状态恶化可升级优先级。
- OS 焦点和最近输入只产生非权威 `presenceHint`。它可延迟 Ready/重复提醒的声音或振动，但必须保留未读；Needs input、Blocked、安全和 Ambiguous 不得被完全抑制。
- 支持静音时段、稍后提醒、仅振动、Provider 独立音量和每分钟振动预算。
- StopWatch、桌面托盘和未来 Surface 共享 ACK 状态。

## 6. Controller Lease

Host 对会话的写操作一次只授予一个 Controller Lease：电脑、本 StopWatch 或未来手机。只读 Surface 不需要 Lease。

- Lease 结构至少包含 `host/provider/session/holder/epoch/expiresAt`；每个 Watch 写命令携带 epoch，Bridge 原子校验。
- StopWatch 发起语音或动作时申请短期 Lease；结束或超时后释放。
- 电脑通过明确的 Take Control 操作、全局热键或 Bridge-managed 输入入口增加 epoch 并夺权；焦点窗口本身不是安全依据。
- Lease 丢失时设备保留草稿、停止自动提交，并显示新的控制端。
- 只有 Managed 会话能申请写 Lease；Importable/Observed 会话只读。
- 远程模式必须在 Lease 之外再使用端到端加密与设备撤销。

## 7. 诊断体系

### 设备端机器可读诊断

建议 USB Serial 命令：

```text
diag status
diag selftest
diag transport
diag audio <seconds>
diag input <seconds>
diag render <seconds>
diag power
diag trace <seconds>
diag pairing-reset CONFIRM
```

结果使用稳定键值格式，覆盖屏幕、触摸、按键、麦克风、扬声器、振动、IMU、RTC、电池、PSRAM、Wi-Fi、BLE 和协议版本。清除配对、恢复出厂和刷写操作必须显式确认。

### Bridge 诊断

- 托盘页面显示 Host、Provider、执行后端、Transport、权限、ASR、版本和最近错误。
- 日志使用 Correlation ID，默认脱敏 Prompt、路径、音频和凭据。
- 支持导出经过脱敏的诊断包；用户可预览内容后再分享。

## 8. 验证金字塔

| 层级 | 内容 | 运行时机 |
|------|------|----------|
| 协议/模型单测 | 正交状态、游标、WAL/Ambiguous、Outbox、Lease、风险分类 | 每次提交 |
| Adapter 契约测试 | Codex/Claude/ASR/Platform/Transport Mock | 每次提交 |
| Web Simulator | 466×466 圆屏、触摸、按键、断线、低电量、双 Provider | 每次 UI 变更 |
| 固件 Host 测试 | 编码、词典、状态机、资源包、序列化 | CI |
| 固件构建 | ESP-IDF 锁定版本、依赖完整性、内存预算 | CI |
| HIL | Mac + Windows，Wi-Fi/BLE/USB，睡眠/恢复/语音 | 每个候选版本 |
| Soak/故障注入 | 24–72 小时、多会话、丢包、重启、时钟漂移、满 Outbox | 里程碑/发布前 |
| 功耗测试 | 五档功耗、通知频率、录音、重连、附件 | 硬件里程碑 |

## 9. UI 与渲染性能

- UI 只消费不可变 Session Snapshot；通信、音频和 Provider 线程不直接操作 LVGL。
- 渲染与事件处理分离；超过帧预算时丢弃中间动画帧，不积压追赶。
- 记录帧时间、触摸采样间隔、无线队列深度、音频 Buffer、堆/PSRAM 水位和掉帧。
- Pet/Fluid 等表现层必须遵守 Animation Budget；低电量或语音期间自动降帧。

## 10. 发布与恢复

每个固件 Release 至少包含：

- 应用、Bootloader、分区表和 OTA 数据；
- Flash 参数、协议版本、最低 Bridge 版本；
- 机器可读签名 Manifest、固件签名、SHA-256 校验和和 Release Notes；
- USB 刷写、OTA、回滚和恢复出厂说明；
- 第三方 Notices、素材许可证和依赖锁文件。

OTA 采用 A/B 或等效可回滚策略；启动健康检查失败时回退旧版本。生产设备同时启用 Secure Boot v2、Flash Encryption 和 anti-rollback。功能回滚只能回到安全版本仍被允许的镜像。Bridge 升级必须先检查设备协议兼容范围，不允许把已连接设备升级到不可恢复状态。

## 11. 发布门槛

- macOS 与 Windows 的安装、配对、睡眠恢复、卸载均通过。
- Codex/Claude 并行 24 小时无状态串线，语音误路由为零。
- Wi-Fi/BLE 切换和断点恢复测试中无重复 Prompt/Cancel，所有无法判定的边界进入 Ambiguous。
- 所有高风险命令在断线、重试和 Lease 竞争下保持 Fail Closed。
- 功耗、内存、掉帧、通知风暴和 ASR 延迟达到已批准的里程碑预算。

完整 Go/No-Go 数值见[M0 技术验证与门槛](../product/m0-validation-gates.md)。

## 12. 参考项目

- [AgentDeck：Daemon/Surface 与原生事件](https://github.com/puritysb/AgentDeck)
- [Stopwatch Micro：Web 原型、串口诊断与 Release Artifact](https://github.com/xuruiray/Stopwatch-Micro)
- [CC Pocket：弱网恢复、Outbox 与多主机](https://github.com/K9i-0/ccpocket)
- [Happy：端到端加密与控制权切换](https://github.com/slopus/happy)
- [FluidBox：双核、不可变快照与性能遥测](https://github.com/omiya-bonsai/STOPWATCH-FluidBox)
