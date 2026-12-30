# 文档总索引

更新日期：2026-08-14

## 1. 硬件与官方资料

| 文档 | 内容 | 状态 |
|------|------|------|
| [官方硬件与开发文档](hardware/official-docs.md) | 产品规格、官方教程、库、固件与建议阅读顺序 | 已整理 |

## 2. 社区调研

| 文档 | 内容 | 状态 |
|------|------|------|
| [GitHub 热门项目调研](research/github-projects.md) | Top 10、代表项目功能、可复用设计和风险 | 已整理 |
| [社区项目功能矩阵](research/community-feature-matrix.md) | StopWatch 与相邻 Agent 项目的采用/改造/拒绝决策 | 已整理 |
| [Codex/Claude 接入方式](research/provider-integration.md) | 官方接入能力、事件适配、安全边界 | 已整理 |
| [对抗性问题调研与解决方案](research/adversarial-issues-research-and-solutions.md) | Provider、投递、安全、BLE、ASR、Lease、状态和续航的证据与整改 | 已整理 |
| 小红书项目榜单 | 需要已登录页面及可靠互动量数据 | 待补充 |

## 3. 产品设计

| 文档 | 内容 | 状态 |
|------|------|------|
| [需求与建议方案](product/requirements-and-proposal.md) | 用户场景、功能优先级、架构、MVP 和待确认项 | 已确认，持续更新 |
| [产品决策记录](product/decision-log.md) | 已确认、建议默认和待决策事项 | 持续更新 |
| [M0 技术验证与 Go/No-Go 门槛](product/m0-validation-gates.md) | 可以开始的 Spike、协议冻结条件和失败处理 | 执行中 |
| [StopWatch UI 第三轮审查与修订规范](ui/round-3-design-audit.md) | 圆屏空间、原生毛玻璃、Provider 切换、语音状态与上下抽屉 | 已确认并实现首个模拟器切片 |
| [UI 模拟器设计 QA](ui/design-qa.md) | 最终参考稿、浏览器截图、交互覆盖、差异修订和验收结果 | 通过 |

## 4. 系统架构

| 文档 | 内容 | 状态 |
|------|------|------|
| [传输、跨平台 Bridge 与安全](architecture/transport-and-bridge.md) | Wi-Fi/BLE/USB、协议、macOS/Windows、配对与安全 | 讨论稿 |
| [BLE 本地回退传输生命周期](architecture/ble-transport-lifecycle.md) | 静态/运行内存证据、Wi-Fi/BLE 互斥切换状态机与真机门槛 | 实现中 |
| [Watch NVS Host Profile 存储](architecture/watch-nvs-profile-storage.md) | NVS blob 容量预算、Host Profile 布局、格式版本与重新配对 | 已实现，待真机验证 |
| [Watch 实时数据快照](architecture/watch-data-snapshot.md) | Bridge→Watch 的版本化 Provider/Task/Notification/Approval 快照与本地状态边界 | 开发中 |
| [语音、ASR、词典与指令整理](architecture/voice-and-asr.md) | 可替换 ASR、三级词典、Prompt 整理、审阅与隐私 | 讨论稿 |
| [状态、通知、宠物与续航](architecture/state-pets-and-power.md) | 双 Provider 通知、统一四态、Pets 边界和功耗计划 | 讨论稿 |
| [可靠性、验证与发布](architecture/reliability-testing-and-release.md) | Attention、Outbox、Simulator、HIL、诊断与固件发布 | 讨论稿 |

## 5. 开发与验证

| 文档 | 内容 | 状态 |
|------|------|------|
| [固件开发与真机刷新安全门](development/firmware-safety-gates.md) | 哈希锁定候选、默认 dry-run、设备身份、单分区刷新与启动日志门禁 | 已实现 |
| [VibeCoding 全功能验收矩阵](development/full-function-acceptance-matrix.md) | 每项设计功能的实现证据、自动化门与不可替代的真机/Windows HIL | 离线收口中 |
| [2026-08-15 真机与 Windows HIL Runbook](development/2026-08-15-hil-runbook.md) | 实验候选、停止条件、Voice/BLE/双 Provider/Windows/功耗有序验收 | 待执行 |

## 6. 实现入口

| 文档 | 内容 | 状态 |
|------|------|------|
| [Bridge M0 工程](../bridge/README.md) | Node 24 骨架、HTTPS 运行入口、设备注册、测试、Smoke 和只读 Codex 联调 | 开发中 |
| [466×466 UI 交互模拟器](../simulator/README.md) | 共享状态模型、圆屏 Canvas 渲染、手势、审批、ASR 与 A+B 返回 | 可运行首版 |

## 7. 如何使用这套资料

- 查硬件接口和编译环境：从“官方硬件与开发文档”开始。
- 评估已有实现：查看“GitHub 热门项目调研”。
- 决定是否采纳社区功能：查看“社区项目功能矩阵”。
- 设计桌面桥接服务：查看“Codex/Claude 接入方式”。
- 开始技术验证：按“M0 技术验证与 Go/No-Go 门槛”执行；用户偏好不阻塞 M0-A/B，但 P0 Gate 未通过前不得冻结协议或进入完整 MVP。

## 8. 维护约定

- 外部资料保留原始链接、检索日期和适用版本。
- Star、产品价格和软件接口属于动态信息，使用前应重新核验。
- 不复制第三方仓库源代码；复用前必须检查许可证。
- 小红书等无法验证的数据不写成确定性排行榜。
