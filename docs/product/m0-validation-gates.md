# M0 技术验证与 Go/No-Go 门槛

更新日期：2026-08-09

## 开发判定

可以立即开始 M0 Spike；暂不开始完整 MVP，也不冻结协议。M0 的交付物是证据、可运行骨架和明确取舍，不是演示视频。

## Gate 清单

| Gate | 必须回答的问题 | 通过条件 | 未通过处理 |
|------|----------------|----------|------------|
| G-01 Provider | 能否在 Mac/Windows 管理 Codex 与 Claude，会话所有权是什么 | Managed/Importable/Observed 矩阵、契约测试和版本记录完整 | 不支持的动作降为只读；若核心 Managed 路径不成立则停止 M1 |
| G-02 投递 | 崩溃边界会不会重复 Prompt/Cancel | WAL 故障注入无重复副作用；歧义全部进入 Ambiguous | 不得自动重发；修订协议后重测 |
| G-03 安全 | 配对、传输、存储、OTA 能否抵抗重放/伪造/降级 | Threat Model、加密配对、撤销、签名 OTA 与开发/生产烧录演练通过 | 无线写操作保持关闭 |
| G-04 BLE 音频 | Mac/Windows 弱网回退能否传语音且质量可用 | 100×30 秒、成功率/延迟/关键 Token/功耗达目标 | 调整 Codec 或硬件/承诺；不能以焦点粘贴代替 |
| G-05 ASR 意图 | 整理器能否保持用户原意并阻断危险变化 | 300 条 M0 集无静默语义反转、Protected Token 损坏或误路由 | 仅 Raw/电脑确认，继续改模型与验证器 |
| G-06 Lease | 多 Surface 是否会争抢写入 | epoch 失效、夺权、过期、断线和 Observed 只读测试通过 | 禁用 Watch 写操作 |
| G-07 续航 | 450 mAh 是否达到可佩戴使用模型 | Workday/Standby/Deep Sleep 三档整机数据达目标 | 优化后复测；仍失败则调整电池/形态 |
| G-08 交互 | 两键+触摸是否会误路由或误操作 | 真机任务测试无误路由/误 Interrupt/Reject | 重新设计手势，不带病进入 M1 |
| G-09 企业 Windows | 无管理员权、禁 BLE、无 WSL、VPN/睡眠时是否可诊断 | 安装前 Capability Report 与 USB/localhost 路径可用 | 明确 Unsupported 原因；不能假装已兼容 |
| G-10 故障透明 | Shell/Core/Runner 崩溃后状态是否可信 | 独立注入故障，可恢复或明确 Unknown，无假成功 | 缩小故障承诺并补对账机制 |

## 协议冻结条件

以下内容在 G-01 至 G-07 通过后才可冻结：

- 正交状态模型与投递状态；
- Session 所有权和 Provider Capability；
- 安全握手、身份、撤销和防重放字段；
- requestId、Lease epoch、WAL/ACK/Ambiguous 语义；
- 音频能力协商、Codec、分片与流控；
- Snapshot/Delta、数据来源和新鲜度。

Budget、Pet 资源和动画不阻塞协议冻结，必须保持可插拔且不能控制核心行为。

## 尚需用户确认，但不阻塞 M0-A/B

1. 产品优先保证“10 小时可佩戴工作日”，还是“桌面底座常亮体验”。
2. 首轮 ASR 基准允许哪些云服务，以及所在企业环境是否禁止音频离机。
3. Provider/Host Selector 的最终交互偏好；M0 先测试显式顶部选择器。
4. 已确认首版 Watch 支持 Reject/Interrupt/Approve/Approval All；M0 必须分别验证 Codex native session scope 与 Claude permission-prompt-tool/Bridge session policy。
5. 是否需要离开本机 BLE/Wi-Fi 范围的远程模式；建议不进入首版。

## 开始 M0 前还需要的现实输入

- 一台 StopWatch C152 真机、USB 数据线和可复测电流量测设备；
- 个人 Mac 的型号/系统版本；受限企业 Windows 的版本、是否可安装应用、蓝牙策略和 WSL/Git Bash 状态；
- Codex/Claude 当前使用形态：App、CLI、VS Code、原生 Windows、Git Bash 或 WSL；
- 可用于 ASR 基准的隐私规则与示例词典；
- 是否允许准备一台专用生产安全样机用于 eFuse/OTA 演练。
