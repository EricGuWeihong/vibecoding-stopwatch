# GitHub StopWatch 项目调研

检索日期：2026-08-09
排序口径：GitHub 官方仓库搜索中明确提及 `M5Stack StopWatch` 的公开仓库，按 Star 降序。Star 是时间快照。

本文件记录榜单与代表项目；跨项目的完整功能矩阵和本项目采用决策见[社区项目功能矩阵](community-feature-matrix.md)。

## Top 10

| # | 仓库 | Star | 主要用途 |
|---:|------|-----:|----------|
| 1 | [GOROman/vibewatch](https://github.com/GOROman/vibewatch) | 106 | 多 Agent 状态、实体审批、Plan/AI 动作和按住说话 |
| 2 | [m5stack/M5StopWatch-UserDemo](https://github.com/m5stack/M5StopWatch-UserDemo) | 20 | 官方硬件评估与出厂综合 Demo |
| 3 | [alexjc-tech/cc-island](https://github.com/alexjc-tech/cc-island) | 17 | Codex/Claude 用量、额度和成本显示 |
| 4 | [Do-fei/kurisu-codex-stopwatch](https://github.com/Do-fei/kurisu-codex-stopwatch) | 12 | Codex 状态、用量、事件、语音和角色化伴侣 |
| 5 | [EthanM2025/meme](https://github.com/EthanM2025/meme) | 6 | 通用 AI 编程语音输入、状态与桌宠 |
| 6 | [Zanetach/baize-watch](https://github.com/Zanetach/baize-watch) | 3 | 桌面状态监视服务和固件 |
| 7 | [Jiaranbb/voice-coding-badge](https://github.com/Jiaranbb/voice-coding-badge) | 2 | 语音编程徽章 |
| 8 | [xuruiray/Stopwatch-Micro](https://github.com/xuruiray/Stopwatch-Micro) | 2 | Codex Micro 兼容层与专用固件 |
| 9 | [aokko2000/iroirotokei](https://github.com/aokko2000/iroirotokei) | 2 | 色彩时钟与 IMU/语音交互实验 |
| 10 | [omiya-bonsai/STOPWATCH-FluidBox](https://github.com/omiya-bonsai/STOPWATCH-FluidBox) | 1 | IMU 驱动的流体模拟 Demo |

## 代表项目拆解

### Vibe Watch

值得借鉴：

- 圆形界面同时显示六个 Agent 状态。
- 实体按键与屏幕上的 NG/OK 位置保持一致。
- Plan、AI、快速动作和按住说话集中在 Action 层。
- 声音、振动、动画表达同一个状态，减少看屏时间。
- 支持三个主机配对槽位。

潜在限制：

- 采用 BLE HID 时容易退化成“键盘宏”，难以获得完整、结构化的 Agent 事件。
- 直接实体审批具有误触和上下文不足风险。

### CC Island

值得借鉴：

- Mac 是大脑、StopWatch 是显示与交互终端。
- 设备不保存令牌，只接收已经聚合的数字。
- 同屏显示 Codex 与 Claude 的短周期/周周期额度、重置时间、成本和 token。
- 使用 BLE Nordic UART Service，通信量小、功耗较低。
- 作为官方出厂固件中的独立 App，保留其他内置功能。

潜在限制：

- 读取本地凭据文件、Keychain 或未公开 usage endpoint 对版本变化敏感。
- 用量监控不能替代结构化会话控制接口。

### Kurisu Codex StopWatch

值得借鉴：

- 明确状态机：idle、thinking、command running、waiting、replied、error。
- Wi-Fi 连接本地 Mac bridge，Bridge 再接 Codex App Server、会话日志与用量缓存。
- 提供事件摘要、按住说话、震动反馈和配置门户。
- pairing token 与配置门户超时是有价值的基本安全措施。

潜在限制：

- 轮询 HTTP 会增加延迟与无线唤醒频率；实时事件更适合 WebSocket。
- 将 Wi-Fi 和 Bridge 地址编译进本地头文件不适合普通用户安装。

### Meme

值得借鉴：

- 按住按键录音、松开发送，是最自然的无唤醒词语音交互。
- 16 kHz/16-bit PCM 经 Wi-Fi WebSocket 传到 Mac 转写。
- Claude/Codex 独立页面、统一 Dashboard、桌宠页形成清楚的信息层级。
- 不只绑定 Agent API，也能把转写文字粘贴到当前应用，提供兼容兜底。

潜在限制：

- “自动粘贴到当前焦点窗口”可能把指令发送到错误应用。
- 通过桌面自动化发送 Enter/清空输入缺少结构化会话与权限语义。

## 共性需求

从代表项目可以归纳出以下高价值能力：

1. 一眼看懂 Agent 当前状态。
2. 多会话/多 Provider 快速切换。
3. 完成、失败、等待确认时用振动/声音通知。
4. 按住说话发起或补充指令。
5. 查看最近回复摘要与任务标题。
6. 取消长时间任务。
7. 查看额度、token、成本和剩余窗口。
8. 安全处理批准/拒绝。
9. 本地桥接、设备不保存云端凭据。
10. 简单配网、配对、断线恢复和后台自启动。

进一步拆解较小项目和相邻 Agent 工具后，还应增加：

11. 多 Host Profile 与明确的控制权切换。
12. 通知队列、去重、Snooze 和“用户正在查看时抑制”。
13. 弱网事件补偿、可靠 Outbox 和按风险分类的重试。
14. 发送前 Recall 与发送后 Interrupt 的语义分离。
15. Budget 数据新鲜度、阈值穿越提醒和最后好值缓存。
16. Web Simulator、串口自检、HIL、依赖锁定和可回滚发布。
17. App Shell、Ambient Clock、BLE 电量和可选附件能力发现。

## 本项目应避免的做法

- 不把 API Key、OAuth token 或项目源码写入固件。
- 不依赖模拟键盘作为唯一控制方式。
- 不把未公开 usage endpoint 当成核心业务接口。
- 不在 466×466 圆屏上显示长代码 diff。
- 不允许单次误触直接批准高风险 Shell/写文件操作。
- 不让设备直接暴露 Codex App Server 或 Claude SDK 服务。

## 许可证提醒

本文件只总结设计思想。正式复用代码前，应逐个核验仓库许可证、第三方依赖许可证和素材授权。
