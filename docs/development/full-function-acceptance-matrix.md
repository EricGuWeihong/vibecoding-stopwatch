# VibeCoding 全功能验收矩阵

更新时间：2026-08-14

本表区分“离线可证明”与“必须 HIL”。Simulator、Host fixture 和编译通过不能替代真机、企业 Windows 策略或整机电流证据。

| 功能 | 实现事实 | 自动化/静态门 | 明日 HIL 门 |
|---|---|---|---|
| 原生 App 与导航 | 仅注册新增 `VibeCoding` App；A+B 沿用 `KeyManager::GoHome` | 稳定 Xtensa 全量链接；原 App 启动日志清单门 | 连续进出 50 次、A+B 20 次，无复位 |
| Codex/Claude 切换 | 左右滑动；当前 Provider 完整标签，另一侧仅 Attention 数字 | Watch UI reducer/renderer 测试 | 真机滑动、触控边界、两 Provider 实时数据 |
| Tasks | 当前 Provider 列表、前置红黄绿状态点、精确 Host/Session 路由 | Snapshot decoder、command router、focus fail-closed 测试 | Codex App/Claude CLI 各 3 个真实会话；不支持聚焦时显示 unsupported |
| Notifications | 24 小时历史、持久化、点击精确路由 | history TTL/持久化/投影测试 | 跨午夜、Bridge 重启、点击真实会话 |
| 审批 | Reject、Interrupt、Approve Once、Approve for Session | Codex/Claude router、Broker、Lease、防重放与集成测试 | 两 Provider 各动作真实回执；断链时不自动重放 |
| Voice UI | 右肩进入；Listening→Analyzing→Review；Finish 立即停 FFT；Delete/Retry/Input | Voice UI/transfer/PCM Host fixture；ELF 符号与单麦克风 owner 门 | 30 次录音，取消/失败/重试/超时；界面持续响应 |
| 百炼 ASR | 电脑端私密配置、实时 ASR、词典、整理、原文与整理稿、显式审阅 | 协议、配置、WebSocket、Refiner、故障注入测试 | 真实中文/英文/项目词各 10 条；错误配置不泄露 Key |
| Provider Input | Review 后绑定原 Host/Provider/Session/Lease；歧义不重发 | Codex App Server/Claude stream-json adapter 测试 | Codex App 与 Claude CLI 各 10 次真实提交/Interrupt |
| Usage | Codex 官方 App Server额度；Claude 仅展示可验证来源，不伪造百分比 | usage parser/cache/projector 测试 | 登录账户真实周/月/Token 与桌面端对账 |
| Pets | Provider Pet Profile 决定资产与短语；未知 ID 安全回退 | Pet profile/renderer 测试；两份独立固件资产链接 | Codex/Claude 切换与点击互动 30 次 |
| 充电/电量 | PMIC 本地事实；充电显示闪电与百分比 | 固件构建、状态绘制测试 | USB 插拔 20 次、电量变化与原生 StatusBar 对账 |
| Wi-Fi | Security2 配对、多 Host、加 Wi-Fi、TLS pinning、重连 | Pairing/TLS/NVS/Doctor/配置测试 | Mac/Windows 各配对一次；换网、断网、重启、睡眠恢复 |
| BLE 控制数据面 | Wi-Fi/BLE 互斥；AES-GCM+HMAC Envelope；有界分片；Controller Lease | Golden vector、回组内存上限、mac Helper 构建、双 Xtensa 构建 | Guest 隔离下 snapshot/approval/task；断线/回切各 30 次 |
| BLE 生命周期 | 30 s Wi-Fi 故障滞回、5 min 冷却、60 s 无 Central 回 Wi-Fi；副作用中不切换；stop 专用任务+3 s Supervisor | 11 个 Host fixture、BLE 内存门、稳定 ELF 禁止 BLE start | 内存三检查点、广播/连接/订阅、stop 卡住故障注入、65 s 无复位 |
| macOS | CoreBluetooth 当前用户 Helper、Bridge、自启动 | Swift 编译、plist、codesign、helper NDJSON 测试 | macOS 26 蓝牙授权、睡眠/唤醒、登录自启动 |
| Windows 11 | WinRT GATT 当前用户 Helper 源码、MSIX capability、无管理员设计 | 共享协议测试与源码审查；macOS 不伪报 Windows build | 无管理员权限的 Windows 上 .NET build、当前用户注册、蓝牙策略、睡眠与 CLI Hook |
| 续航 | 互斥无线与省电模式；不常驻双无线 | 状态/策略与构建门 | 电流仪测 Interactive/Voice/Ambient/24h Standby；达到设计目标才发布 |
| 恢复/发布 | 16 MB、固定 OTA 偏移、MAC/SHA/禁刷 SHA、默认 dry-run | 全量 review、分区余量、ELF/栈/managed checksum/镜像新鲜度 | 只刷内容锁定 HIL 候选；verify_flash；屏幕启动门与回滚演练 |

## 不得误报的外部边界

- Codex Desktop 公开接口没有按任意既存 taskId 聚焦窗口的稳定入口；Observed 会话保持只读/`unsupported`。
- Claude 任意外部正在运行的 turn 不能被 Bridge 无条件接管；只有 Hook 待审批或 VibeCoding 管理的 CLI 子进程开放相应写动作。
- Windows 企业策略、蓝牙 consent 与当前用户包注册必须在受管企业电脑上实测，源码与 macOS 测试不能替代。
- BLE 音频吞吐、整机续航和真机无死循环只能由 HIL 数据晋级；未过门时 Wi-Fi 语音仍是正式能力，BLE 只公布已验证的控制能力。
