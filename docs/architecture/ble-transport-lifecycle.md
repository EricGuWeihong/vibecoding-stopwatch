# BLE 本地回退传输生命周期

更新日期：2026-12-30

## 发布结论

BLE 是标准功能：默认固件（`VIBECODING_BLE_RUNTIME=ON`）链接并可启动 BLE Runtime，只有一套
`firmware:review` / `firmware:flash` 流程，审查清单 profile 为 `standard-ble-runtime`。不带 BLE 的构建
（`-D VIBECODING_BLE_RUNTIME=OFF`）只作为 `--scope full` 的开发者基线，用来计算 BLE 的静态 DIRAM 开销，不产出可刷清单。

手表出厂默认 **WI-FI ONLY**。在 Settings → CONNECTION 选 BLE ONLY 或 AUTO，并在电脑上构建、配置 BLE helper
（见 [bridge/README.md](../../bridge/README.md#ble)）后才会使用 BLE。验证范围与已知风险见 [SECURITY.md](../../SECURITY.md)：
Windows 11 上经作者约一个月日常使用（单表单机，企业隔离网络）；macOS helper 仅做过早期短时验证，未经长期验证；
BLE 关闭路径、功耗、多主机切换未做系统性验证。

企业 Guest 网络隔离时，云端 ASR 仍由桌面 Bridge 联网；StopWatch 与 Bridge 的 Snapshot、命令和 PCM 链路切换到 BLE。两套无线不永久并行。

## 已实现事实

- Service/Request/Response UUID、分片、MTU 协商和 Controller Lease 已冻结；应用记录使用 AES-256-GCM，并以现有设备密钥派生方向密钥。
- 固件 Peripheral 支持广播、Central 连接、Write/Notify、严格有界回组、请求/响应交换和断线状态。
- Wi-Fi Manager 增加正式 `Deinitialize()`：在其内部锁内停止 Station/AP、释放 driver 并更新自身状态；Receiver 不再绕过 Manager 直接 deinit。
- 该 managed-component 改动同时绑定上游 `CHECKSUMS.json`、完整可重放 patch SHA 与修改后文件 SHA；任意不一致都会让 review 失败。
- BLE stop 在独立 FreeRTOS task 中执行。ESP-IDF v5.5.4 的 `nimble_port_stop()` 内部存在无限 semaphore 等待，因此 Receiver/UI 不直接调用它；Supervisor 最多等待 3 秒并进入显式 Fault，避免界面任务被拖入死循环。
- 三种连接偏好：
  - **WI-FI ONLY**（出厂默认）：从不启动 BLE；
  - **AUTO**：Wi-Fi/Bridge 连续 30 秒不可用才请求 BLE。进入 BLE 后**不会自动回到 Wi-Fi**——广播中没有 Central
    连接是正常等待状态，不是失败；要回 Wi-Fi 需在手表设置里切换或重启手表。这也是出厂默认不选 AUTO 的原因；
  - **BLE ONLY**：直接请求 BLE，不等 Wi-Fi 失败。
- 内存门拒绝或 controller 启动失败后，手表回到 Wi-Fi 并冷却 5 分钟才再次尝试；BLE ONLY 同样遵守冷却，
  期间 Settings 的 CONNECTION 行显示 `BLE COOLDOWN`。在手表设置里重新选择连接偏好会清除冷却。
- 任何副作用命令在途时延后切换。
- 偏好保存在 NVS；已保存过偏好的手表升级后保持原值。
- 所有成功切换都会推进 Transport Lease 并清零链路序列；旧链路请求不能跨 Transport 自动重放。
- macOS Helper 在当前用户上下文运行，断线后恢复扫描；Node Adapter 对 Helper 崩溃、协议畸形、写超时和永不 ready 均有界终止并重启，既有 frame handler 不丢失。
- Windows Helper 使用 WinRT `BluetoothLEAdvertisementWatcher` 发现可连接且名称匹配的未配对 Watch，再以 Bluetooth 地址建立 GATT；仅在服务/特征校验和 Notify 订阅成功后才发送唯一的 `ready`。无需管理员的设计与 MSIX capability 已完成；受管企业 Windows 11 的 Bluetooth 策略因组织而异，能否使用需在目标电脑上实测。
- 单表假设：Bridge 只按设备注册表中第一块启用的 controller 手表的广播名扫描，一台电脑同时只服务一块手表。

## 状态机

```text
WiFiActive
  -> QuiescingWifi
  -> DeinitializingWifi
  -> EvaluatingBleMemory
  -> StartingBle
  -> BleActive
  -> QuiescingBle
  -> StoppingBle
  -> StartingWifi
  -> WiFiActive
```

失败策略：

- 内存门拒绝或 BLE start 失败：恢复 Wi-Fi 并进入 5 分钟冷却（AUTO 与 BLE ONLY 都一样）；
- BLE stop 超时（3 秒）或失败：进入 Fault，手表显示 `RADIO ERROR`，需要重启手表；不在后台继续操作已经不确定的
  controller。该路径未做故障注入验证；
- Wi-Fi 恢复失败进入 Fault，不反复双向切换；
- mutation 在途时请求保留并稍后重试，不丢弃也不跨链路重发；
- 32 位 `millis()` 回绕由显式 tracking flag + 无符号差值处理，不使用 `0` 作为未开始哨兵。

## 离线门与 HIL 门

离线门（`firmware:review`）要求：标准构建的 `CMakeCache.txt` 含 `VIBECODING_BLE_RUNTIME:BOOL=ON`，ELF 含 BLE
生命周期符号（`WatchBridgeBleTransport::start()` / `requestStop()` / `exchange(`、`advanceTransportLifecycle()`、
`WifiManager::Deinitialize()`）与 Voice 符号；managed-component 完整性、单麦克风 owner、应用分区余量
（≥ 512 KiB）、静态 DIRAM（与无 BLE 基线比较）、Node 测试和 Host fixture。审查生成两小时有效、内容寻址的
v4 清单；`firmware:flash` 只接受 v4 + `standard-ble-runtime`，并要求完整 SHA、`--expected-mac`、24 小时内的
整片备份和固定应用偏移。细节见 [固件开发与真机刷新安全门](../development/firmware-safety-gates.md)。

运行时碎片（BLE 启动那一刻的最大连续空闲块）无法从链接产物预测，只能看真机日志。发版检查：在真机上抓一次
`BLE runtime gate: ready largest=X required=Y`，`X − Y < 8 KiB` 不发版。

真机证据（HIL）现状见 [全功能验收矩阵](../development/full-function-acceptance-matrix.md)；其中
「BLE ONLY ↔ WI-FI ONLY 手动切换 30 轮并旁听串口」尚待做。
