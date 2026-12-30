# 社区项目功能矩阵与采用决策

更新日期：2026-08-09
用途：将社区项目的设计模式转化为本项目的采用、改造、拒绝或观察决策。功能描述以公开 README 为依据，不代表代码质量或生产成熟度。

## 1. StopWatch 直接相关项目

| 项目 | 高价值模式 | 决策 | 如何进入本项目 |
|------|------------|------|----------------|
| [Vibe Watch](https://github.com/GOROman/vibewatch) | 六会话、三个主机槽、物理/屏幕空间映射、多感官反馈、设备端设置 | 采用并强化 | 多主机 Profile、Agent Carousel、可配置声音/振动；Approve 增加风险边界 |
| [M5StopWatch-UserDemo](https://github.com/m5stack/M5StopWatch-UserDemo) | 官方 ESP-IDF/LVGL/Mooncake 硬件与 App 基线 | 采用 | 作为 BSP、外设初始化和 App Shell 基线，保留时钟/秒表等模块 |
| [CC Island](https://github.com/alexjc-tech/cc-island) | 双 Provider 额度、重置倒计时、成本/Token、80% 阈值、独立 App | 改造采用 | Budget 页面、阈值只提醒一次、数据来源/新鲜度；不依赖未公开端点做核心控制 |
| [Kurisu](https://github.com/Do-fei/kurisu-codex-stopwatch) | 细状态、Events、回复摘要、配置门户超时、事件振动 | 采用 | 事件历史、摘要、配对/配置超时；HTTP 轮询改为事件推送 |
| [Meme](https://github.com/EthanM2025/meme) | 十字页面、Todo 点阵、双 Provider 完成音、模型/推理强度、宠物 | 改造采用 | 圆屏信息架构、任务检查点、Provider 音色；拒绝焦点自动粘贴和 2 秒轮询 |
| [Baize Watch](https://github.com/Zanetach/baize-watch) | 多 ASR/TTS、RMS/最短录音、短回复上限、服务发现、浏览器诊断 | 改造采用 | 类型化 Voice Adapter、音质门限、诊断页、发现协议；连续对话默认关闭 |
| [Voice Coding Badge](https://github.com/Jiaranbb/voice-coding-badge) | 免手持语音、短时撤销、自检、BLE 电量、低亮时钟、抬腕唤醒 | 改造采用 | 发送缓冲/中断、启动自检、电量 Service、Ambient Clock；BLE HID 仅兼容模式 |
| [Stopwatch Micro](https://github.com/xuruiray/Stopwatch-Micro) | Web 原型、串口自检、性能 Trace、Release Manifest、依赖锁定、配对清除 | 采用工程方法 | Web Simulator、机器可读诊断、HIL、校验和、版本锁定；拒绝私有 Vendor 协议依赖 |
| [Iroirotokei](https://github.com/aokko2000/iroirotokei) | 圆周滑动、IMU 交互、局部设置自动确认、外设/底座、功率上限 | 选择性采用 | 圆周 Scrubber、抬腕/静音手势、Accessory Capability；核心功能不依赖附件 |
| [FluidBox](https://github.com/omiya-bonsai/STOPWATCH-FluidBox) | 双核分工、不可变三缓冲、丢帧不追赶、聚合性能指标 | 采用工程方法 | UI 快照、渲染帧预算、通信/音频不被动画阻塞、性能遥测 |

## 2. 相邻 AI Agent 控制项目

| 项目 | 高价值模式 | 决策 | 如何进入本项目 |
|------|------------|------|----------------|
| [AgentDeck](https://github.com/puritysb/AgentDeck) | Daemon 是产品、硬件是薄 Surface、原生事件优先、无硬件 Dashboard、多机器 Worker | 采用架构 | Bridge Core + Surface Adapter；Bridge 故障不影响 Agent；Web/TUI Simulator |
| [Agent Island](https://github.com/tristan666666/agent-island) | macOS/Windows、你的回合队列、用户正在查看时抑制、离开后再提醒 | 采用 | Attention Engine：排队、去重、抑制、稍后提醒、通知预算 |
| [CodexIsland](https://github.com/ericjypark/codex-island) | Stale-while-error、低功耗模式、刷新间隔、使用量表现偏好 | 采用 | 失败保留最后好值并标过期，不把错误显示成 0；Budget 数据限频 |
| [CC Pocket](https://github.com/K9i-0/ccpocket) | 漏失流恢复、离线 Outbox、QR/mDNS、多主机、工作树隔离 | 改造采用 | 快照+事件游标、草稿 Outbox、多主机档案；副作用命令先对账再重试 |
| [Happy](https://github.com/slopus/happy) | 端到端加密、手机/电脑控制权切换 | 长期采用 | 未来远程模式使用 E2EE 和 Controller Lease；本地键盘可立即夺回控制权 |
| [OpenMicro](https://github.com/stephenleo/OpenMicro) | 快速动作、模式切换、游戏手柄动作词汇 | 选择性采用 | Prompt 模板、Plan/Default 等 Provider 能力动作；键盘自动化只做回退 |
| [ESP-SR](https://github.com/espressif/esp-sr) | ESP32-S3 AFE、VAD、降噪、唤醒词、离线命令 | 技术验证 | 首先验证 VAD/NS 对 PTT 音质/功耗收益；唤醒词作为可选高功耗模式 |

## 3. 采用优先级

### 架构基线：现在就纳入

- Bridge Core、Platform/Provider/Transport/Voice/Surface Adapter。
- 多主机 Profile、Controller Lease、事件游标、快照和幂等命令。
- Attention Engine、可靠 Outbox、数据新鲜度和能力协商。
- App Shell、Web Simulator、串口诊断、HIL 和 Release Manifest。

### 首个完整闭环：优先实现

- Agent Carousel、全局 Inbox、Provider 分色/分音、事件摘要。
- PTT、音质门限、ASR/词典/整理、发送缓冲与显式中断。
- BLE/Wi-Fi 自动选择、BLE Battery Service、Ambient Clock、抬腕唤醒。
- Budget 页面可先使用 Mock/公开稳定来源；无法稳定获取时显示 Unknown/Stale。

### 后续增强

- Todo/检查点、Prompt 模板、TTS 短摘要、附件和桌面底座。
- 多 Surface、跨机器 Worker、远程 E2EE、低风险审批。
- 端侧 VAD/NS、可选唤醒词和连续语音模式。

## 4. 明确拒绝作为核心路径

- 当前焦点窗口粘贴、固定延时后发送 Enter、以 Cmd+Z 假装撤回。
- 依赖未公开 Provider Usage/Vendor HID 协议保证核心功能。
- 固件轮询桌面状态、多个通知互相覆盖、断线后盲目重发命令。
- 宠物动画或附件阻塞音频、无线、触摸和电源管理。
- 只有真实硬件才能验证 UI，或发布没有 Manifest/校验和/回滚说明的固件。

## 5. 许可证与证据边界

- 本文借鉴公开的功能思想，不复制第三方实现。
- 复用代码、图标、声音、宠物和协议前必须检查许可证、商标与素材权利。
- README 宣称的功能需要通过本项目技术验证，不能直接当作性能保证。
- 未公开接口只允许隔离在可替换 Adapter 中，并必须提供 Unknown/Stale 降级体验。
