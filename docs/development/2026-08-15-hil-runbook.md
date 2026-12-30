# 2026-08-15 VibeCoding 真机与 Windows HIL Runbook

> 已被取代：BLE 已并入标准固件，独立的实验固件与 HIL 审查/刷写工具已删除。现行流程见 [固件开发与真机刷新安全门](firmware-safety-gates.md)。

本清单是实验 BLE 候选晋级前的证据门，不是“边刷边猜”的调试步骤。任何 Stop 条件出现后，保存证据、恢复已知稳定候选，不在同一轮继续尝试新镜像。

## 0. 开始条件

- StopWatch 已开机、用户明确进入 HIL 窗口；只连接这一台设备。
- `bridge:doctor --json` 的 runtime、watch、voice 为 `ready`；Codex 与 Claude 登录状态分别记录。
- 先运行 `firmware:review`，保留稳定候选 SHA；再运行 `firmware:review-ble-hil`，保留两小时有效的实验候选 SHA。
- 分别执行稳定和实验刷写命令的无参数 dry-run；确认 MAC `02:00:00:00:00:01`、偏移 `0x20000`、16MB 和完整 SHA。
- 不启动串口 monitor，不让其他程序占用 USB-Serial/JTAG。

Stop：任何测试、managed checksum、构建、内存、分区、新鲜度或 SHA 门失败；USB 目标不唯一；实验 SHA 等于永久禁刷的 `153b33…` 或 `dee199…`。

## 1. 一次受控实验刷新

只使用 `firmware:flash-ble-hil`，同时给出 `--experimental-ble-hil --execute`、唯一端口、固定 MAC 和完整 SHA。工具只写 `ota_0@0x20000`，esptool 验证 Hash 后做一次 hard reset 并释放 USB。

刷新后不要立刻重刷。先观察原生 Launcher 60 秒，再进入 VibeCoding。记录：屏幕视频、reset reason、三条 `BLE_MEMORY` 检查点、免费内部内存/最大块、Receiver 状态和 Bridge 日志时间线。

Stop：黑屏、自动复位、启动重复、panic、watchdog、abort、stack overflow、malloc failure、BLE assert、Launcher/任一原生 App 缺失或三条内存记录不完整。

## 2. 原生 UI 与 Voice 基线

1. VibeCoding 进出 50 次；A+B 返回 20 次；原生其他 App 各打开一次。
2. Codex/Claude 左右滑动 30 次；Task、Notification、Settings 抽屉反向滑动关闭。
3. 宠物各点击 30 次；验证 Provider 各自资产，不接受硬编码复用。
4. 插拔 USB 充电 20 次，闪电和百分比与原生 StatusBar 对账。
5. Voice 录音 30 轮：Listening 中径向 FFT；Finish 后 FFT 立即停止并进入 Analyzing；成功进入无文本框 Review；Delete、Retry、Input 各 10 次。
6. 中文、英文、项目词各 10 条，与百炼 raw/refined 结果对账；日志不得出现 API Key、Workspace 私密内容或完整语音正文。

Stop：UI 无响应超过阶段 deadline；页面跳错；Voice 永久停在 Finishing/Capture Complete/Analyzing；Cancel 不能回到可重录状态；重复提交；PSRAM/heap 单调下降；任何重启。

## 3. macOS BLE 数据面

1. 确认当前用户 BLE Helper 配置有效，Bridge 启动后 Helper 获得蓝牙权限并扫描精确设备名。
2. 在 Guest 网络隔离下保持电脑可访问百炼云端，让 Watch 连续 30 秒无法访问 Wi-Fi Bridge；验证自动 BLE 广播、连接、订阅和 Snapshot 恢复。
3. 真实执行 Codex/Claude Snapshot、Task/Notification、Reject、Interrupt、Approve Once、Approve for Session 和 Voice；记录 Command ID/Lease，确认每项只执行一次。
4. 强制断开/重连 30 次；Helper 崩溃 10 次；畸形 frame、未知 write id、写超时各注入 3 次。Bridge 必须有界重启 Helper，Watch UI 仍可返回原生菜单。
5. BLE 无 Central 60 秒后验证恢复 Wi-Fi；再重复 Wi-Fi→BLE→Wi-Fi 30 次。副作用命令在途时切换请求必须延后。

Stop：跨链路自动重发、审批或语音重复提交；旧 Lease 仍可写；BLE stop 使 UI 卡死；3 秒 Supervisor 后仍继续双向切换；恢复 Wi-Fi 失败却后台无限重试。

## 4. Provider 与用量对账

- Codex：将 Watch 左右弧与 Codex App Server `account/rateLimits/read`、可用时的 `account/usage/read` 对账。剩余比例必须自下向上着色，灰色表示已消耗。
- Claude：订阅账户只显示官方 CLI 能验证的数据。若 CLI 仅提供 `/status` 的交互显示而无公开机器接口，Watch 必须显示 `SEE /STATUS`，不得伪造周/月百分比。
- Task running/attention 与 Codex App、Claude CLI 真实会话对账；不支持任意外部窗口聚焦时显示 `unsupported`，不猜 deep link 或坐标。

## 5. Windows 11 无管理员 HIL

1. 在无管理员权限的 Windows 当前用户目录完成 .NET build 和 MSIX capability 注册；不得写 Program Files、系统服务或管理员注册表。
2. 运行 `bridge:ble-helper-config -- --helper <当前用户目录中的绝对 exe 路径>` 生成 v2 `ble-helper.json`（自动固定 SHA-256），再运行 `bridge:doctor --json`；不要手写或复制旧 v1 配置。
3. 配置 Claude PermissionRequest Hook 的 `command + args` exec form；路径含空格测试一次。
4. 完成 Windows BLE 扫描/连接/Snapshot、审批四动作、Voice、断线重连、睡眠/唤醒和登录自启动。
5. 与 macOS 控制权切换：同一时刻只能有一个 Controller Lease；旧电脑不能写。

Stop：需要管理员权限；Windows 蓝牙策略禁止 capability；Helper 无法构建/注册；多 Host 同时能写。以上属于平台 HIL 未通过，不得用 macOS 结果替代。

## 6. 长稳、功耗与晋级

- Launcher 65 秒、VibeCoding Interactive 30 分钟、Voice 30 轮、BLE 往返 30 次、睡眠/唤醒 20 次，全程无复位/死循环。
- 使用电流仪记录 Interactive、Voice、Ambient 和 24h Standby；没有测量结果时续航保持“未验证”。
- 保存候选 SHA、完整测试报告、Bridge/Helper 脱敏日志、视频、内存点、功耗和 Windows build 输出。
- 只有所有 Stop 条件均未触发，才另行生成稳定晋级评审；绝不直接把实验 manifest 改名为稳定 manifest。

若失败，使用稳定 `firmware:flash` 的独立内容锁定候选恢复 `ota_0`，并以完整 `verify_flash`/屏幕启动证据确认恢复。永久禁刷失败 SHA 后再做源码和证据审查。
