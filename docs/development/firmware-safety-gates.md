# 固件开发与真机刷新安全门

更新日期：2026-12-30

## 目标

VibeCoding 固件必须先经过可重复审查，默认不得访问或写入真机。开发工具将“构建成功”和“允许刷新”分成两个独立状态，避免未审查镜像、错误设备、错误偏移或启动回归再次进入真机。

## 固定流程

项目使用 Node 24。当前工作区没有全局 `node` 时，应使用 Codex 工作区提供的 Node 运行以下 TypeScript 入口。

### 1. 生成审查候选

```bash
node bridge/src/firmware/review-firmware.ts
```

该命令必须依次通过：

- Bridge 自动化测试（范围由 `--scope` 决定，见 [固件门禁三档](firmware-gate-scopes.md)）；
- 固件 Host fixture（Windows 用 MSVC `/W4 /WX`，macOS 用脚本）；
- managed component 校验和与 `test_capture_boot_log.py`；
- 锁定的 ESP-IDF v5.5.4 标准构建：`-D VIBECODING_BLE_RUNTIME=ON reconfigure build`；
- `--scope full` 另编一次无 BLE 开发者基线（`-D VIBECODING_BLE_RUNTIME=OFF`），用于 IDF DIRAM 对比（见下文「BLE Runtime 门」）；
- 工程名、ESP32-S3 target、固定 OTA 应用偏移和分区余量检查；
- 源码与构建产物新鲜度检查；
- 构建目录 `CMakeCache.txt` 含 `VIBECODING_BLE_RUNTIME:BOOL=ON`，ELF 含 BLE 生命周期符号与 6 个 Voice 符号；
- ELF 中存在启动入口实际引用的只读 BLE 内存遥测（`logBleMemoryCheckpoint`）；
- 单麦克风 owner（恰好一处音频输入读取）；
- 固件 SHA-256 和至少 512 KiB 应用分区余量。

通过后，工具把镜像复制到以 SHA-256 命名的只读候选路径，并生成两小时有效的哈希锁定清单（`version: 4`，
`review.profile: "standard-ble-runtime"`，严格键集合）：

```text
firmware/vibecoding-stopwatch/build/reviewed/
├── candidate-<sha256>.bin
└── firmware-manifest.json
```

后续重新构建不会改变已审查候选。刷新前仍会重新核验文件大小和完整 SHA-256。

### 2. 默认 dry-run

```bash
node bridge/src/firmware/flash-reviewed-firmware.ts
```

无参数调用只读取清单并输出应用偏移和 SHA-256，不读取备份、不打开串口、不复位设备、不写入 Flash。审查清单只描述镜像，不绑定任何设备；目标设备在执行时绑定（见下）。

刷写器只接受 v4 + `standard-ble-runtime` 清单。旧的 v2（原 BLE 实验候选）和 v3（原无 BLE 稳定候选）清单会被拒绝，
提示重新运行 `firmware:review`；旧参数 `--experimental-ble-hil` 也会报错并指向这套流程。

### 3. 显式真机刷新

只有在人工确认需要真机验证、且已对这块手表做过 24 小时内的整片备份（见“全 Flash 备份证明”）后，才能同时提供下列参数：

```bash
node bridge/src/firmware/flash-reviewed-firmware.ts \
  --execute \
  --port /dev/cu.usbmodemXXXX \
  --expected-mac <备份输出的 TARGET，例如 02:00:00:00:00:01> \
  --confirm-sha256 <完整的 64 位 SHA-256> \
  [--backup-manifest <绝对路径/flash-backup-manifest.json>]
```

执行门禁包括：

- 只接受明确的 macOS USB Modem 或 Windows COM 端口；
- 代码里不内置任何设备 MAC。三个 MAC 必须一致才会写入：操作者显式给出的 `--expected-mac`、整片备份清单记录的 `targetMac`、写入前 esptool 从连接设备读出的 MAC；
- 未给 `--backup-manifest` 时使用默认备份目录里最新的一份；备份必须不超过 24 小时，且二进制大小与 SHA-256 重新校验通过；
- 只写固定 `0x20000` 的 OTA 应用镜像，不写 Bootloader、分区表、NVS 或其他应用；
- esptool 必须明确返回数据哈希校验成功；
- 写入后先保持设备不复位，由独立日志工具执行一次受控复位；
- 连续采集至少 65 秒日志，并验证 Launcher、所有原生 App 和 VibeCoding 各初始化一次；
- 任意 panic、watchdog、abort、内存错误、BLE assert、重复启动或重启提示都会让门禁失败。

> **已知缺口（2026-08-29）：`capture_boot_log.py` 在 StopWatch 上抓不到启动过程。**
> 它在同一个串口句柄上复位再读，而本设备用原生 USB-JTAG，复位会重新枚举、句柄随即失效。
> 实测三次分别得到 329 字节（uptime 已 94 秒，说明根本没复位）、22 字节、0 字节；
> 改成复位后重开端口仍为 0 字节，怀疑早期日志在 USB CDC 完成枚举前就已发出。
> 另外该脚本**只采集、不校验**——本节描述的检查点顺序、事实位与 panic 校验没有对应实现。
> 在补齐之前，写入后的固件只能停留在 `HIL_PENDING`，不得据此晋级。
> 详见[Watch NVS Host Profile 存储](../architecture/watch-nvs-profile-storage.md)第 6 节。

门禁失败后保持 USB 连接并停止继续刷新，先保存 `build/reviewed/boot-stability.log`、定位问题和审查恢复镜像。不得用重复刷新代替诊断。

## BLE Runtime 门

BLE 是标准功能，只有一套审查与刷写流程。可刷候选必须同时满足：构建目录 `CMakeCache.txt` 记录
`VIBECODING_BLE_RUNTIME:BOOL=ON`，且 ELF 含 `WatchBridgeBleTransport::start()`、`requestStop()`、`exchange(`、
`WatchBridgeReceiver::advanceTransportLifecycle()`、`WifiManager::Deinitialize()`；否则拒绝（`ble-runtime-not-configured`
/ `ble-runtime-not-linked`）。CMake 选项换成新名字 `VIBECODING_BLE_RUNTIME`，是为了让旧构建目录缓存里残留的旧选项
不会悄悄编出无 BLE 镜像；标准构建还会显式传 `-D VIBECODING_BLE_RUNTIME=ON`。

### 静态内存（离线）

`--scope full` 另编一次无 BLE 开发者基线（Windows 默认 `%LOCALAPPDATA%\VibeCoding\build\stopwatch-no-ble-baseline`，
可用 `VIBECODING_NO_BLE_BASELINE_BUILD_DIR` 改写；macOS 为 `firmware/vibecoding-stopwatch/build-no-ble-baseline/`），
断言基线 ELF **没有** BLE `start()`，并用两份 IDF DIRAM 报告算出 BLE 的静态 DIRAM 开销（清单字段
`bleStaticDiramDeltaBytes`）。`--scope feature` / `change` 沿用已有基线；没有基线时报错，先跑一次 `--scope full`。
基线只用于测量，从不产出可刷清单。

标准镜像剩余静态 DIRAM 至少要覆盖：controller 连续块 `0x5800`、8 KiB 连续安全量和 64 KiB 启动后余量
（合计 96 256 字节，清单字段 `bleRequiredDiramFreeBytes`）。这三个常量与固件运行时内存门
`watch_bridge_ble_gate.h` 一致，`bridge/test/ble-memory-budget.test.ts` 解析该头文件做断言，任何一边改动都会让测试失败。
`0x5800` 来自作者设备实测（BLE Runtime 用该值日常运行约一个月），不是通用保证。

### 运行时内存（只能看真机日志）

运行时碎片——BLE 启动那一刻的最大连续内部空闲块——无法从链接产物预测，只能靠真机日志。固件在切换时打印
`BLE runtime gate: <结果> largest=X required=Y free=… required=…`，启动后打印 `BLE start ok: largest …->… consumed=…`。

**发版检查**：用候选镜像在真机上切到 BLE 一次，抓到 `BLE runtime gate: ready largest=X required=Y`；
`X − Y < 8 KiB` 时不发版。内存门拒绝或启动失败时手表回到 Wi-Fi 并冷却 5 分钟（BLE ONLY 也一样）。

启动日志另有三个只读检查点：`hal_ready`、`receiver_started`、`native_apps_ready`。每条记录都包含内部 8-bit heap
总空闲、最大连续块、原生 App/Wi-Fi 启动事实和纯策略 gate 结果。日志验收（`reviewBootLog`）要求恰好三条、顺序与
事实位一致，并用与固件相同的阈值重新计算 gate；缺失、重复、乱序或自称 `ready` 但数值不符都会失败。

### 应用分区余量

512 KiB 应用分区余量地板不变。带 BLE 的标准镜像比无 BLE 基线大约 144 KiB（2026-12-30 实测 147 584 字节），
加图片、字体等素材前先算余量：目前可用于新增素材的额度约 115 KiB（同日 `RESERVE` 642 480 − 524 288 = 118 192 字节；
以每次 `firmware:review` 输出的 `RESERVE` 减 524 288 为准）。

### 传输生命周期

连接偏好、AUTO 不自动回 Wi-Fi、冷却与 stop 超时见 [BLE 本地回退传输生命周期](../architecture/ble-transport-lifecycle.md)。
BLE 的连续内部 RAM 门、原生 App 就绪顺序、Wi-Fi 互斥、自动滞回/冷却、stop 失败和 32 位时钟回绕均由 fail-closed
Host fixture 测试。不得通过调换启动顺序反复刷机试错。

### 从旧流程迁移

- `firmware:review-ble-hil`、`firmware:flash-ble-hil`、`--experimental-ble-hil` 与 `ble-hil-safety` 已删除，并入
  `firmware:review` / `firmware:flash`。
- 环境变量 `VIBECODING_BLE_PROBE_BUILD_DIR` 不再使用，改为 `VIBECODING_NO_BLE_BASELINE_BUILD_DIR`。旧探针构建目录
  （Windows `%LOCALAPPDATA%\VibeCoding\build\stopwatch-ble-probe`、macOS `firmware/vibecoding-stopwatch/build-ble-probe/`）
  及其中的 `reviewed-hil/` 已不再使用，可以删除。
- 手表侧：同一分区表，只写 `0x20000`，NVS 与配对不变。原稳定固件（无 BLE）用户升级后默认 WI-FI ONLY；原实验固件
  用户已保存过的连接偏好保留；从未改过设置（依赖旧默认 AUTO）的实验固件用户升级后会变成 WI-FI ONLY，需要在
  Settings → CONNECTION 手动选一次 AUTO 或 BLE ONLY。
- 回滚：新刷写器不接受旧候选。回滚用整片备份（`esptool write_flash 0x0 <备份 bin>`），或检出旧提交、用旧工具重新审查和刷写。

### 全 Flash 备份证明

在任何写入前，先对目标手表执行只读的 16 MiB 全 Flash 备份：

```bash
node bridge/src/firmware/backup-flash.ts --port COM11 [--backup-dir <绝对路径>]
```

该命令只运行 `chip_id` 和 `read_flash 0x0 0x1000000`，不会擦除、复位或写入设备。它将二进制备份和带 SHA-256、`targetMac` 的私有清单写入用户私有目录下的时间戳子目录（不在仓库内）：

- Windows：`%LOCALAPPDATA%\VibeCoding\flash-backups\`
- macOS：`~/Library/Application Support/VibeCoding/flash-backups/`
- Linux：`~/.local/share/vibecoding/flash-backups/`（设置了 `XDG_DATA_HOME` 时用 `$XDG_DATA_HOME/vibecoding/flash-backups/`）

`--backup-dir` 可改写备份根目录。备份含明文 NVS（配对密钥、Wi-Fi 密码），不要分享、上传或提交。旧版本写在仓库 `firmware/backups/` 下的备份仍可通过 `--backup-manifest <绝对路径>` 使用（同样要求 24 小时内）；该目录整体被 `.gitignore` 忽略。

在打开串口前，工具先创建不含敏感数据的 ACL 探针，并用现有的私有文件验证器检查当前用户专用的 Windows ACL（或 Unix owner/mode）。任何 ACL 检查失败都会在访问设备前中止。读取完成后，二进制和随后写入的 manifest 都会再次通过该验证；工具不会在未验证私有性的情况下输出 manifest 路径。执行写入时使用默认目录中最新的备份，或用 `--backup-manifest` 指定一份不超过 24 小时的绝对清单路径：

```bash
node bridge/src/firmware/flash-reviewed-firmware.ts \
  --execute --port COM11 \
  --expected-mac <备份输出的 TARGET> --confirm-sha256 <完整的 64 位 SHA-256> \
  [--backup-manifest <绝对路径\\flash-backup-manifest.json>]
```

写入前工具会重新读取并 SHA-256 校验该全 Flash 二进制，且实际字节数必须同时等于 16 MiB 与清单中的 `flashBytes`，再校验清单的时间、`--expected-mac` 与清单 MAC 一致，最后与当前串口设备 MAC 比对。无 `--execute` 的 dry-run 不要求、也不会读取备份清单或打开串口。

## 禁止操作

- 不对 VibeCoding 工作副本直接执行 `idf.py flash`；
- 不使用任意 `.bin` 路径绕过审查清单；
- 不通过缩短 SHA、模糊端口或跳过 MAC 探测来刷新；
- 不在构建或测试失败后“先上真机看看”；
- 不把模拟器通过或一次正常启动视为 HIL 完成。

上游官方 README 中的 `idf.py flash` 仅用于理解官方工程，不是本项目真机刷新入口。
