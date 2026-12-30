# BLE 本地回退传输生命周期

更新日期：2026-08-14

## 发布结论

稳定候选继续采用 `stable-no-ble-runtime`：ELF 中不允许出现可达的 BLE `start()`。完整 BLE Runtime 已进入独立的 `experimental-ble-hil` 候选，具备固件 GATT 数据面、macOS CoreBluetooth Helper、Windows 11 WinRT Helper 源码、Wi-Fi/BLE 互斥状态机和专用安全门，但在真机广播、回切、长稳和受限企业环境 Windows 验收前不晋级稳定版。

企业 Guest 网络隔离时，云端 ASR 仍由桌面 Bridge 联网；StopWatch 与 Bridge 的 Snapshot、命令和 PCM 链路切换到 BLE。两套无线不永久并行。

## 已实现事实

- Service/Request/Response UUID、分片、MTU 协商和 Controller Lease 已冻结；应用记录使用 AES-256-GCM，并以现有设备密钥派生方向密钥。
- 固件 Peripheral 支持广播、Central 连接、Write/Notify、严格有界回组、请求/响应交换和断线状态。
- Wi-Fi Manager 增加正式 `Deinitialize()`：在其内部锁内停止 Station/AP、释放 driver 并更新自身状态；Receiver 不再绕过 Manager 直接 deinit。
- 该 managed-component 改动同时绑定上游 `CHECKSUMS.json`、完整可重放 patch SHA 与修改后文件 SHA；任意不一致都会让 review 失败。
- BLE stop 在独立 FreeRTOS task 中执行。ESP-IDF v5.5.4 的 `nimble_port_stop()` 内部存在无限 semaphore 等待，因此 Receiver/UI 不直接调用它；Supervisor 最多等待 3 秒并进入显式 Fault，避免界面任务被拖入死循环。
- 自动策略为：Wi-Fi/Bridge 连续 30 秒不可用才请求 BLE；自动尝试后冷却 5 分钟；BLE 60 秒没有 Central 则请求恢复 Wi-Fi；任何副作用命令在途时延后切换。
- 所有成功切换都会推进 Transport Lease 并清零链路序列；旧链路请求不能跨 Transport 自动重放。
- macOS Helper 在当前用户上下文运行，断线后恢复扫描；Node Adapter 对 Helper 崩溃、协议畸形、写超时和永不 ready 均有界终止并重启，既有 frame handler 不丢失。
- Windows Helper 使用 WinRT `BluetoothLEAdvertisementWatcher` 发现可连接且名称匹配的未配对 Watch，再以 Bluetooth 地址建立 GATT；仅在服务/特征校验和 Notify 订阅成功后才发送唯一的 `ready`。无需管理员的设计与 MSIX capability 已完成，但受管企业 Windows 11 的 Bluetooth 策略、实际注册和实验固件仍是 HIL 门，代码路径本身不构成验收结论。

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

- 内存门或 BLE start 失败只恢复 Wi-Fi；
- BLE stop 超时或失败进入 Fault，不在后台继续操作已经不确定的 controller；
- Wi-Fi 恢复失败进入 Fault，不反复双向切换；
- mutation 在途时请求保留并稍后重试，不丢弃也不跨链路重发；
- 32 位 `millis()` 回绕由显式 tracking flag + 无符号差值处理，不使用 `0` 作为未开始哨兵。

## 离线门与 HIL 门

离线门同时要求：稳定/实验双 Xtensa 构建、managed-component 647 文件完整性、单麦克风 owner、Voice 符号、BLE 必需符号、应用分区余量、静态 DIRAM、全部 Node 测试和 11 个 Host fixture。

实验镜像只能由 `firmware:review-ble-hil` 生成两小时有效、内容寻址的清单；`firmware:flash-ble-hil` 还要求 `--experimental-ble-hil`、完整 SHA、固定 MAC 和固定应用偏移。稳定刷写器拒绝实验清单，实验刷写器也拒绝稳定清单。

明日 HIL 必须验证三阶段实际内存、广播/连接/订阅、Guest 隔离数据面、Voice、审批不重放、30 次断线/回切、BLE stop 超时恢复、65 秒无复位和 Windows 当前用户注册。未全部通过前，稳定候选继续保持 BLE start 不可达。
