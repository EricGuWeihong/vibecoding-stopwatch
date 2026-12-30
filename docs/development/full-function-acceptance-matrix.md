# VibeCoding 全功能验收矩阵

更新时间：2026-12-30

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
| BLE 控制数据面 | 标准固件包含；出厂默认 WI-FI ONLY；Wi-Fi/BLE 互斥；X25519 双向认证 + AES-256-GCM 记录层；有界分片；Controller Lease | Golden vector、回组内存上限、mac Helper 构建、标准构建须链接 BLE（`ble-runtime-not-linked`）+ 无 BLE 基线 DIRAM 对比 | 已有：Windows 11 作者约一个月日常使用（单表单机，企业隔离网络）。未做：断线/回切 30 次的系统性记录 |
| BLE 生命周期 | AUTO：30 s Wi-Fi 故障后切 BLE，之后不自动回 Wi-Fi；内存门拒绝或启动失败后冷却 5 min（BLE ONLY 同样）；副作用中不切换；stop 专用任务 + 3 s Supervisor，超时进入 RADIO ERROR 需重启 | transport policy/lifecycle/gate Host fixture、BLE 内存门常量与固件一致的测试 | 发版前抓 `BLE runtime gate: ready largest=X required=Y`（X−Y ≥ 8 KiB）。**待做**：BLE ONLY ↔ WI-FI ONLY 手动切换 30 轮并旁听串口；stop 超时故障注入未做 |
| macOS | CoreBluetooth 当前用户 Helper、Bridge、自启动 | Swift 编译、plist、codesign、helper NDJSON 测试 | 仅做过早期短时验证，未经长期验证；macOS 26 蓝牙授权、睡眠/唤醒、登录自启动待验 |
| Windows 11 | WinRT GATT 当前用户 Helper、MSIX capability、无管理员设计 | 共享协议测试与源码审查；macOS 不伪报 Windows build | 已有：作者设备约一个月日常使用。未做：其他受管电脑的蓝牙策略、睡眠、多主机切换 |
| 续航 | 互斥无线与省电模式；不常驻双无线 | 状态/策略与构建门 | 电流仪测 Interactive/Voice/Ambient/24h Standby；达到设计目标才发布 |
| 恢复/发布 | 16 MB、固定 OTA 偏移、MAC/SHA/禁刷 SHA、默认 dry-run；清单 v4 `standard-ble-runtime`，2 小时有效 | 全量 review、分区余量、ELF/栈/managed checksum/镜像新鲜度 | 只刷内容锁定的审查候选；verify_flash；屏幕启动门与回滚演练 |

## 不得误报的外部边界

- Codex Desktop 公开接口没有按任意既存 taskId 聚焦窗口的稳定入口；Observed 会话保持只读/`unsupported`。
- Claude 任意外部正在运行的 turn 不能被 Bridge 无条件接管；只有 Hook 待审批或 VibeCoding 管理的 CLI 子进程开放相应写动作。
- Windows 企业策略、蓝牙 consent 与当前用户包注册必须在受管企业电脑上实测，源码与 macOS 测试不能替代。
- BLE 关闭路径、功耗、多主机切换未做系统性验证；整机续航只能由 HIL 数据给出结论。

## 待补真机证据

| 项目 | 状态 |
|---|---|
| BLE ONLY ↔ WI-FI ONLY 手动切换 30 轮并旁听串口（无 `RADIO ERROR`、无复位、每轮恢复交换） | 待做 |
| 发版候选的 `BLE runtime gate: ready largest=X required=Y`，确认 X−Y ≥ 8 KiB | 每次发版前做 |
