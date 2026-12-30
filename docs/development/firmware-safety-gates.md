# 固件开发与真机刷新安全门

更新日期：2026-08-13

## 目标

VibeCoding 固件必须先经过可重复审查，默认不得访问或写入真机。开发工具将“构建成功”和“允许刷新”分成两个独立状态，避免未审查镜像、错误设备、错误偏移或启动回归再次进入真机。

## 固定流程

项目使用 Node 24。当前工作区没有全局 `node` 时，应使用 Codex 工作区提供的 Node 运行以下 TypeScript 入口。

### 1. 生成审查候选

```bash
node bridge/src/firmware/review-firmware.ts
```

该命令必须依次通过：

- Bridge 全量自动化测试；
- 11 组固件 Host fixture，并启用 `-Wall -Wextra -Werror`；
- 锁定的 ESP-IDF v5.5.4 `reconfigure build`；
- 独立 `build-ble-probe/` 的 BLE 依赖闭包链接与 IDF DIRAM 对比；
- 工程名、ESP32-S3 target、固定 OTA 应用偏移和分区余量检查；
- 源码与构建产物新鲜度检查；
- ELF 中不存在可达的 BLE Runtime `start()`；
- ELF 中存在稳定入口实际引用的只读 BLE 内存遥测；
- 固件 SHA-256 和至少 512 KiB 应用分区余量。

通过后，工具把镜像复制到以 SHA-256 命名的只读候选路径，并生成两小时有效的哈希锁定清单：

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

## BLE 实验候选

稳定固件候选禁止链接可达的 BLE Runtime 启动路径。离线审查会在单独的 `build-ble-probe/` 中用链接器保留现有 BLE `start()` 依赖闭包，然后比较稳定 ELF 与探针 ELF 的 IDF DIRAM 报告。稳定 ELF 必须无 `start()`，探针 ELF 必须有。

探针剩余静态 DIRAM 至少覆盖：已观察到的 controller 连续块 `0x9800`、8 KiB 连续安全量和 64 KiB 启动后余量。探针通过后，独立命令 `node bridge/src/firmware/review-ble-hil-firmware.ts` 才会生成两小时有效的 `experimental-ble-hil` 内容寻址候选。它重新执行全量测试、11 个 Host fixture、稳定/实验双构建、managed-component 完整性、工程身份/偏移、源码新鲜度、Voice/BLE 符号、单麦克风 owner 和内存门。

稳定固件只读记录三个检查点：`hal_ready`、`receiver_started`、`native_apps_ready`。每条记录都包含内部 8-bit heap 总空闲、最大连续块、原生 App/Wi-Fi 启动事实和纯策略 gate 结果。日志验收要求恰好三条、顺序与事实位一致，并重新计算 gate；缺失、重复、乱序或自称 `ready` 但数值不符都会失败。该遥测不调用 BLE，也不改变现有 Wi-Fi 生命周期。

企业隔离网络下采用互斥本地传输生命周期：Watch 到 Bridge 可用 Wi-Fi 时维持当前路径；连续 30 秒不可达时实验 Runtime 才释放 Wi-Fi 并尝试 BLE，BLE 60 秒无 Central 则恢复 Wi-Fi。该实现只存在于实验候选，当前稳定候选仍不得执行这些动作。

BLE 的连续内部 RAM、原生 App 就绪顺序、Wi-Fi 互斥、自动滞回/冷却、stop 失败和 32 位时钟回绕均由 fail-closed Host fixture 测试。不得通过调换启动顺序反复刷机试错。

实验候选默认也只能 dry-run：

```bash
node bridge/src/firmware/flash-ble-hil-firmware.ts
```

执行时除稳定门的端口、MAC、整片备份和完整 SHA 外，还必须显式提供 `--experimental-ble-hil`。该参数不能使实验候选进入稳定清单；晋级只能依据完整 HIL 记录另行审查。

### 全 Flash 备份证明

在任何稳定或实验 BLE HIL 写入前，先对目标手表执行只读的 16 MiB 全 Flash 备份：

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
node bridge/src/firmware/flash-ble-hil-firmware.ts \
  --execute --experimental-ble-hil --port COM11 \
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
