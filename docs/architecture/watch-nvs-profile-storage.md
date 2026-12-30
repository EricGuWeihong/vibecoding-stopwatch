# Watch NVS Host Profile 存储

更新日期：2026-08-29

Watch 把已配对电脑的 Host Profile 存在 `nvs` 分区的 `vibecode` 命名空间里。本文记录该存储的容量预算、当前布局，以及 2026-08-29 修复配对失败时定下的规则。

## 1. 故障与根因

真机配对在 Security2 握手成功后、写入阶段失败：

```
VibeCoding pairing failed: Watch rejected vibe-config with ESP error 4357
```

`4357` = `0x1105` = `ESP_ERR_NVS_NOT_ENOUGH_SPACE`。错误由 `configEndpoint` 的 `upsertBridgeHostProfile` 原样透传（该函数之前的所有校验失败都返回 `ESP_ERR_INVALID_ARG`，所以 payload 本身是合法的），实际来自 `saveProfiles` 里的 `nvs_set_blob`。

根因是 Host Profile blob 超出 NVS 的单 blob 上限：

- `saveProfiles` 始终写入 `sizeof(StoredBridgeProfiles)`，与实际 profile 数量无关；
- 旧布局中每个 profile 的 `ca_pem[4097]` 占了 4816 字节里的 4097，三个 profile 合计 **14464 字节**；
- `nvs` 分区只有 `0x4000`（16384 字节），且自初始提交起从未变过。

因此这个格式**在任何设备上都从未写成功过**，与剩余空间、Wi-Fi 配置或一次性 code 均无关。

### 1.1 第二层：同一个错误码，不同的原因（2026-08-30）

`profiles_v3` 把 blob 压到 5248 字节，通过了单 blob 上限，但同一个 `4357` 在添加第二台
电脑时再次出现，并且**连同已有 profile 一起丢失**：

```
VibeCoding pairing failed: Watch rejected vibe-config with ESP error 4357
（配对后 Watch 显示 COMPUTERS 0/3）
```

这次撞的不是单 blob 上限，而是**重写预算**：NVS 更新一个 blob 时先写新副本、再释放旧
副本，那一瞬间新旧两份同时占用空间。

| 项 | 数值 |
|---|---|
| `nvs` 分区 | 16384 字节 = 4 页 |
| NVS 保留 1 页用于垃圾回收，可用 | 378 个 entry = 12096 字节 |
| `profiles_v3` blob（**定长**，与存几台无关） | 5248 字节 ≈ 167 个 entry ≈ **44%** |
| 重写时新旧并存 | ≈ 334 个 entry ≈ **88%** |
| 剩给 Wi-Fi 凭据 + `route_*` + 其他命名空间 | ≈ **1408 字节** |

Wi-Fi 凭据（`nvs.net80211` 命名空间）本身通常就要几百字节到 1 KB，因此**任何一次重写
都在临界点上**。这与配了几台电脑无关——blob 是定长的，存 1 台和存 3 台占用完全一样；
第二台电脑只是恰好触发了那次写入。

profile 随之丢失是既有逻辑的正确行为而非新缺陷：失败的写入留下一个半成品记录，下次
`loadProfilesBlob` 判其不可用，交由 `discardUnusableProfilesRecord()` 清除——否则设备
将永久无法配对。代价是必须重新配对。

## 2. 容量预算

ESP-IDF 对单个 blob 的上限是：

```
min(508000, 97.6% × 分区大小 − 4000)
```

对 `0x4000` 分区即 **11990 字节**。这是 `watch_bridge_config_nvs.cpp` 中 `kMaxNvsBlobBytes` 的来源，`static_assert` 按它校验。

> 原先的 `static_assert(... < 16384)` 拿整个分区大小当上限，比真实预算宽 37%，所以 14464 字节的布局在编译期畅通无阻。**改动分区大小时必须同步 `kNvsPartitionBytes`。**

该上限是单 blob 的。整个分区还要容纳 Wi-Fi 凭据、`route_*` 覆盖、`active_idx`、传输偏好和其他命名空间，所以**通过 `static_assert` 是必要条件而非充分条件**。

### 2.1 重写预算（这才是充分条件）

上面那句警告正是 1.1 踩中的。因此现在**同时**校验重写成本：

```c
constexpr std::size_t kMaxRewriteBytes = kNvsPartitionBytes / 4;   // 4096

static_assert(sizeof(StoredBridgeProfileRecordV4) <= kMaxNvsBlobBytes, ...);
static_assert(2 * (sizeof(StoredBridgeProfileRecordV4) +
                   sizeof(StoredBridgeProfileIndexV4)) <= kMaxRewriteBytes, ...);
```

一次保存的瞬时占用是 `2 × (记录 + 索引)` = `2 × (1752 + 16)` = **3536 字节，约 29%**
（旧布局是 88%）。四分之一分区的余量留给 Wi-Fi 凭据与其余记录共存。

**新增字段或提高 `kMaxBridgeHostProfiles` 时，看的是这条断言，不是单 blob 上限。**

## 3. 当前布局

| 记录 | Key | 大小 | 说明 |
|------|-----|------|------|
| 索引 | `pindex_v4` | 16 | `count` 与 `active_index`，每次配对都重写 |
| 单台电脑 | `prof_v4_0..2` | 1752 | 8 字节头 + 1744 字段块 |
| 路由覆盖 | `route_0..2` | 358 | 每台一条，可选 |
| 活动索引 | `active_idx` | 1 | 切换电脑时单独重写 |

**一台电脑一条记录**，而不是一个装下全部的数组。新增或修改一台只重写它自己那条加索引；
其余两台的字节纹丝不动。这是 1.1 那个故障的根本修法——不是把 blob 改小一点，而是让
"改一台电脑"不再等于"重写全部电脑"。

每台电脑的**字段布局与 v3 完全相同**（`StoredBridgeProfileV3`），只有编排方式变了，
因此编解码逻辑一行未改。每条记录自带 `magic`/`version`/`size`，可独立校验。

写入顺序是**先记录、后索引**：只有记录而无索引条目的记录仅仅是无人引用，而索引承诺了
一条尚不存在的记录，正是 1.1 里让用户丢掉配置的那个不可用状态。

`kMaxCaPemBytes = 1024` 的依据：Bridge 的 `generateBridgeCertificate` 固定生成自签 **P-256** 证书，实测 PEM 为 **672 字节**，无 RSA 分支。1024 留出约 350 字节余量，同时把 profile 数组压到预算的 44%。

`validateBridgeDeviceConfig` 的 `ca_pem` 上限与该常量绑定（`>= kMaxCaPemBytes` 即拒绝）。两者必须同步：只缩存储不收紧校验，会让超长 PEM 通过校验后在 `copyString` 处静默失败。

## 4. 版本与迁移策略

`profiles_v3` → `profiles_v4`，key、magic（`VBC4`）和 version 一并推进。布局变了就必须
换 key——沿用旧 key 时残留 blob 会被 `size` 字段判为 `Invalid`，从而**硬阻断配对**；换
key 后旧记录只是读不到，配对照常进行。

`profiles_v3` 已加入 `eraseLegacyRecords()` 的清理列表，因此**首次成功配对会自动回收那
5248 字节**，升级无需手工擦除 NVS。前提是那次配对本身能写成功；若分区已经满到写不进
去，见第 6 节的恢复步骤。

早前的 `profiles_v2` → `profiles_v3` 同样不提供迁移，理由如下：

**不提供从旧格式的迁移。** `loadBridgeHostProfiles` 只读 `profiles_v3`，读不到即返回 `Missing`。取舍如下：

- 布局变了就必须换 key。沿用旧 key 时，残留 blob 会被 `size` 字段校验判为 `Invalid`，导致 `upsertBridgeHostProfile` 返回 `ESP_ERR_INVALID_STATE` 而**硬阻断配对**；换 key 后旧记录只是读不到，配对照常。
- `profiles_v2` 没有装机量（该格式从未写成功过），无需迁移。
- `config_v1`（profile 之前的单机格式）有装机量，但迁移进来的条目会占用一个 profile 槽位且只能显示为 `PAIRED COMPUTER`，用户重新配对后反而多出一条僵尸记录。

**代价：升级固件后，此前已配对的电脑需要重新配对一次。**

配对成功提交 `profiles_v3` 之后，`eraseLegacyRecords()` 会擦除 `config_v1` 和 `profiles_v2`，回收约 4756 字节。顺序是先提交新格式再擦旧记录，中途掉电不会两头落空。

## 5. 已删除的遗留入口

迁移路径移除后，下列代码变为不可达，已一并删除，避免与"只认 `profiles_v3`"的规则冲突：

| 删除项 | 原因 |
|--------|------|
| `saveBridgeDeviceConfig()` | 无调用方，且会造出 `legacy-host` profile |
| `upsertBridgeHostProfile` 中 `host_id == "legacy-host"` 的证书复用分支 | 无迁移路径后不可能成立 |
| `loadBridgeDeviceConfig` 的 Settings 键值兜底层 | 读取 profile 之前的更旧格式，与本文第 4 节的取舍矛盾 |
| `eraseBridgeDeviceConfig()` | 声明并实现但全仓库无调用方 |
| `StoredBridgeConfigV1` / `loadBlobConfigV1()` / `kConfigMagic` / `kConfigVersion` | 随 v1 读取路径一同移除；留在匿名命名空间会触发 `-Werror=unused-function` |

`loadBridgeDeviceConfig` 现在是活动 profile 的直接投影：读不到 `profiles_v3` 即返回 `Missing`。

> **已知缺口：** 表上没有"删除已配对电脑"的入口。三个槽位占满后 `upsertBridgeHostProfile` 返回 `ESP_ERR_NO_MEM`，只能重新烧录或换 `host_id`。要补这个入口时，被删的 `eraseBridgeDeviceConfig()` 可从 git 历史取回。

## 6. 验证状态

### 已验证

| 项目 | 结果 |
|------|------|
| `npm test` | 391 passed / 0 failed |
| Host fixtures（`-Wall -Wextra -Werror`） | 16 通过 |
| 回归验证 | `ca_pem` 改回 `4097` 时新 `static_assert` 如期报错 |
| 锁定 ESP-IDF v5.5.4 构建 | 通过，应用分区余量 872352 字节 |
| `firmware:review` | `REVIEW_PASSED`，SHA256 `cea99d50…8aefe` |
| BLE 内存门 | `BLE_STATIC_DELTA 12860`，`PROBE_FREE 132621 > REQUIRED 112640` |
| Managed component 完整性 | 7 组件 / 1364 文件 |
| 真机写入 | `FLASH_HASH_VERIFIED_AND_RESET`，MAC `02:00:00:00:00:01`，仅 `0x20000` |
| 构建可复现 | 补丁状态修复后重跑 review，SHA256 与已烧录镜像逐字节一致 |
| 设备运行 | 人工确认表正常显示 UI |

### 未通过：启动日志门禁

`flash-reviewed-firmware.ts` 写入后输出 `HIL_PENDING`，安全门要求的"复位并采集 ≥65 秒启动日志、验证 `hal_ready` / `receiver_started` / `native_apps_ready` 恰好各一次且无 panic"**尚未取得证据**。

`scripts/capture_boot_log.py` 在本机抓不到启动过程：

- 它在**同一个串口句柄**上复位再读（源码注释称这样"early USB console bytes are not lost"）。本设备用原生 USB-JTAG，复位会重新枚举，句柄随即失效；
- 三次尝试分别得到 329 字节（uptime 已 94 秒，即根本没复位）、22 字节、0 字节；
- 改写成"复位后重开端口"仍为 0 字节，怀疑早期日志在 USB CDC 完成枚举前就已发出，host 物理上收不到。

此外 `capture_boot_log.py` **只采集、不校验**——它把日志写到 stdout 就结束。安全门文档描述的检查点与 panic 校验没有对应的自动化实现。

**结论：该固件按仓库自身标准仍处于 `HIL_PENDING`，不得据此晋级。**要补齐证据需断电重上电配合采集，或把控制台改到 UART。

## 7. 在另一台电脑上接手

从零开始到完成配对的完整链路。步骤 1–2 每台电脑做一次，步骤 3–4 只需在要烧录固件的那台上做。

### 1. Bridge 依赖

```bash
pnpm install --frozen-lockfile
```

**不能跳过。** 仓库只有一个运行时依赖（`ws`），但缺了它 `bridge:doctor`、`bridge:start` 和 Voice 相关入口都会直接抛 `ERR_MODULE_NOT_FOUND`，而不是给出可读的提示。需要 Node.js 24 以上。

### 2. 体检

```bash
npm run bridge:doctor
```

未配对的机器上 `runtime`/`watch` 显示 `MISSING` 属正常；`node`、`platform` 必须 `READY`，接了表时 `usb` 也应为 `READY`。

### 3. 固件依赖与工具链

只在需要重新烧录固件时执行。`firmware/toolchains/`、`components/`、`managed_components/` 全在 `.gitignore` 中，克隆后都不存在。

```bash
python3 firmware/vibecoding-stopwatch/fetch_repos_archives.py
git clone -b v5.5.4 --depth 1 --recursive --shallow-submodules \
  https://github.com/espressif/esp-idf.git firmware/toolchains/esp-idf-v5.5.4

export IDF_TOOLS_PATH="$PWD/firmware/toolchains/espressif-tools"
export SSL_CERT_FILE=$(python3 -c "import certifi;print(certifi.where())")
./firmware/toolchains/esp-idf-v5.5.4/install.sh esp32s3
"$IDF_TOOLS_PATH/python_env/idf5.5_py3.12_env/bin/python" \
  firmware/toolchains/esp-idf-v5.5.4/tools/idf_tools.py install cmake ninja
```

审查脚本按**固定路径**查找工具链，全部必须存在：

```text
firmware/toolchains/esp-idf-v5.5.4/tools/idf_size.py
firmware/toolchains/espressif-tools/python_env/idf5.5_py3.12_env/bin/python
firmware/toolchains/espressif-tools/tools/xtensa-esp-elf/esp-14.2.0_20260121/…/xtensa-esp32s3-elf-nm
firmware/toolchains/espressif-tools/tools/esp-rom-elfs/20241011
firmware/toolchains/espressif-tools/tools/cmake/3.30.2
firmware/toolchains/espressif-tools/tools/ninja/1.12.1
```

#### 必须用 Python 3.12

venv 目录名 `idf5.5_py3.12_env` 硬编码在四个 review/flash 脚本里。`install.sh` 用 PATH 里的 `python3` 建 venv，若那是 3.11 就会生成 `idf5.5_py3.11_env`，脚本随即找不到解释器。用 3.12 重建即可，**不要去改脚本里的路径**——那会让仓库偏离自己的版本锁定：

```bash
/path/to/python3.12 firmware/toolchains/esp-idf-v5.5.4/tools/idf_tools.py install-python-env
```

#### `install.sh esp32s3` 不装 cmake/ninja

macOS 上它默认使用系统的，但 `build_locked_idf.sh` 把版本写死为 `cmake/3.30.2` 和 `ninja/1.12.1`，必须按上面那条 `idf_tools.py install cmake ninja` 补装。

#### python.org 的 Framework Python 没有 CA 证书

若 `python3` 指向 `/Library/Frameworks/Python.framework/…`，`install.sh` 的每个下载都会以 `[SSL: CERTIFICATE_VERIFY_FAILED]` 失败，**而且 `install.sh` 仍会以 0 退出**，只留下空的工具目录。不要看退出码，要确认 `espressif-tools/tools/` 下真有工具链。无需改动系统证书库，导出 `SSL_CERT_FILE` 指向已安装的 certifi 即可（见上）。

#### Git smart-protocol 拉 lvgl 容易超时

`fetch_repos.py` 会在 lvgl 处抛 `CalledProcessError`（`git clone` 退出 128）并中止，其后的 M5IOE1、M5PM1、BMI270 根本不会尝试。改用官方 codeload 归档的 `fetch_repos_archives.py`（上面已采用）。

该脚本拒绝覆盖没有 `.source-ref` / `.source-url` 标记的目录（`Refusing to replace existing unverified source`）。混用过两种方式时，先 `rm -rf firmware/vibecoding-stopwatch/components/*` 再统一用归档拉取。

> **补丁应用有过两个静默失败，均已修复（2026-08-29）。**留档以便识别旧行为：
> `apply_patch` 原先用 `git apply`，而 `git apply` 把补丁路径解析到**外层仓库**而非 `-C` 指定的目录。归档解出的组件没有自己的 `.git`，git 便向上找到本工作区仓库，发现 `components/` 被忽略，于是静默匹配不到任何文件并返回 0——补丁报告"已应用"，文件却原封不动。`fetch_repos.py` 不受影响，因为 `git clone` 会给每个组件留下 `.git`。
> 改用 `patch` 后还有第二个陷阱：`--batch` 对 `Reversed (or previously applied) patch detected! Assume -R?` 默认回答 yes，因此对已打补丁的树做正向 apply 会**静默把补丁撤销**并返回 0。必须带 `-N`。现在 `PATCH_BASE` 为 `patch -p1 -F 0 -N --batch`，并在应用后以反向 dry-run 确认落地。

#### 先构建一次，再跑 review

`review-firmware.ts` 在构建**之前**先扫 `managed_components/` 做完整性校验，而该目录是 IDF 组件管理器在首次 `reconfigure` 时创建的。全新克隆直接跑 review 必然得到：

```text
ENOENT: no such file or directory, scandir '.../managed_components'
```

先手动构建一次即可：

```bash
./firmware/vibecoding-stopwatch/scripts/build_locked_idf.sh
```

#### 手工应用 esp-wifi-connect 补丁

`patches/78__esp-wifi-connect.override.json` 声明了 `78__esp-wifi-connect` 的 patched 哈希，`verifyManagedComponent` **要求文件等于 patched 值**，否则 review 报：

```text
Managed component integrity mismatch: wifi_manager.cc
```

但**仓库里没有任何脚本或文档会应用这个补丁**——managed component 由 IDF 组件管理器在构建时拉取，不在 `repos.json` 覆盖范围内。构建完成后手工执行一次：

```bash
cd firmware/vibecoding-stopwatch
patch -p1 -F 0 -N --batch -d managed_components/78__esp-wifi-connect \
  -i "$PWD/patches/esp-wifi-connect-deinitialize.patch"
```

打完后两个文件应与 override 中的 `patched_size` / `patched_hash` 完全一致：

```text
include/wifi_manager.h   3854   87a03c18…4f82c
wifi_manager.cc          9507   ba0cf4ee…0e2cc
```

`managed_components/` 同样位于外层 git 仓库且被忽略，所以这里也**不能**用 `git apply`。

### 4. 审查与烧录

```bash
npm run firmware:review
npm run firmware:flash
```

`firmware:flash` 无参数是 dry-run，只打印目标 MAC、偏移和 SHA-256。真机写入需显式三参数，细节见[固件开发与真机刷新安全门](../development/firmware-safety-gates.md)。

### 5. 配对

固件更新后**每台电脑都要重新配对**（旧格式不再迁移）。先在表上打开 `VibeCoding → Settings → Computers → Add Computer` 取得 username 和一次性 code（3 分钟有效），然后：

```bash
npm run bridge:pair -- --host-name "EXAMPLE MAC"
```

- `--host-name` 决定表上显示的名称，上限 64 字节，允许空格。省略时取 `hostname()`，会显示成 `example-mac.local` 这类主机名。
- `host_id` 仍由 `hostname()` 派生，用于识别同一台电脑的重复配对，不参与显示。
- 表已配好 Wi-Fi 时加 `--skip-wifi`。
- USB 端口和 LAN 地址在唯一时自动探测，否则用 `--port` / `--bridge-host` 指定。

**一次性 code 和 Wi-Fi 密码必须在交互式终端里手动输入**：`pair-cli.ts` 的 `secretQuestion()` 要求 `process.stdin.isTTY`，非交互环境会直接报 `secret input requires an interactive terminal`。CLI 虽然支持 `--code` / `--wifi-password` 传参，但那会把凭据写进 shell 历史，不建议使用。

配对成功后会直接拉起 Bridge。日常启动：

```bash
npm run bridge:start
```

## 8. 添加第 2、3 台电脑

槽位上限 `kMaxBridgeHostProfiles = 3`。新增一台与首次配对是同一条命令，**不需要先删除
已有的**：

```bash
npm run bridge:pair -- --host-name "MacBook Pro" --skip-wifi
```

- 在**新**电脑上执行，`host_id` 由该机 `hostname()` 派生；`host_id` 相同视为同一台电脑
  的重复配对，会覆盖原记录而不占新槽位。
- 表已联网时用 `--skip-wifi`，避免重复走 Wi-Fi 配置。
- 表上仍需 `Settings → Computers → Add Computer` 取一次性 code（3 分钟有效）。
- 配对完成后在表上 `Settings → Computers` 选择要连的那台；活动选择存在 `active_idx`。

两台电脑同时运行 Bridge 是允许的，但**同一时刻只有活动 profile 对应的那台在通信**。表上
`COMPUTERS n/3` 显示的是已存的 profile 数，与网络连通性无关。

### 失败特征与处置

| 现象 | 含义 | 处置 |
|---|---|---|
| `ESP error 4357` | `ESP_ERR_NVS_NOT_ENOUGH_SPACE`，分区写不下 | 见下方恢复步骤 |
| `ESP error 4354` | `ESP_ERR_NVS_NOT_FOUND` | 记录不存在，重新配对 |
| 配对后 `COMPUTERS 0/3` | 半成品记录已被 `discardUnusableProfilesRecord()` 清除 | 重新配对全部电脑 |
| `COMPUTERS n/3` 但无通信 | Wi-Fi 在线但活动 profile 指向未运行 Bridge 的电脑 | 表上切换活动电脑，或启动对应 Bridge |

**注意 `COMPUTERS 0/3` 与 `connection online` 可以同时出现**：后者是 Wi-Fi 连通性，不代表
连上了任何一台电脑。判断实际在跟哪台通信，看该机 Bridge 日志是否还在收 `Watch exchange`。

### 多台电脑与语音配置

**表在同一时刻只跟一台电脑通信**——`active_idx` 指向的那台。配对第二台只是多占一个槽位，
不会改变活动选择，因此配好 MacBook 之后语音仍然走原来那台。要切换：表上
`Settings → Computers` 选中目标电脑。

由此带来一个容易误判的现象：**在新电脑上启动 Bridge 后语音"照常可用"，其实是旧电脑在
干活**。判断方法是看两边 Bridge 的启动横幅与日志：

```
VibeCoding Voice enabled (Bailian ASR, profile from file); Input targets: codex, window
VibeCoding Voice DISABLED (missing) - the Watch will report voice_unsupported.
```

以及哪一台的日志里在增长 `voice.submit` / `Watch exchange`。

每台电脑的语音配置是**各自独立的私密文件，不在仓库里**：

| 项 | 位置 | 是否入库 |
|---|---|---|
| 百炼 API key | `~/Library/Application Support/VibeCoding/bailian-api-key` | 否，私密 |
| `voice.json` | `~/Library/Application Support/VibeCoding/voice.json` | 否，含绝对路径 |
| 词典 | `bridge/config/voice-dictionary.json` | **是**，随仓库分发 |

因此新电脑上要跑一次（词典指向该机自己的 clone 路径）：

```bash
node bridge/src/asr/voice-config-cli.ts \
  --workspace-id <ID> --region cn-beijing --model qwen-flash --language zh \
  --api-key-file "$HOME/Library/Application Support/VibeCoding/bailian-api-key" \
  --dictionary "$PWD/bridge/config/voice-dictionary.json"
```

没配的话该台 Bridge 会明确打出 `Voice DISABLED`，表上表现为 `voice_unsupported`。

> 2026-08-30 之前，`bridge:pair` 配对成功后自动拉起的 Bridge 走的是
> `startBridgeRuntime({ config })` 这条精简路径，不装配语音、Provider 与窗口输入，
> 于是配对后的第一次听写必然报 `voice_unsupported`——看起来像没配置，实为入口不同。
> 现已统一走 `startConfiguredBridge()`，与 `bridge:start` 完全一致。

### 分区已满时的恢复

v4 之后正常配对不应再触发 4357。若从旧固件升级且分区已满到连一次写入都容不下，
`eraseLegacyRecords()` 没有机会执行，此时需要擦除整个 NVS 分区（**Wi-Fi 凭据一并丢失，
之后要重新配网**）：

```bash
python3 -m esptool --chip esp32s3 --port /dev/cu.usbmodemXXXX erase_region 0x9000 0x4000
```

偏移与长度取自 `partitions.csv` 的 `nvs` 行。该操作不触碰应用镜像，与刷机安全门无关——
安全门只约束写入 `0x20000` 的 OTA 镜像。擦除后按第 5 节重新配网并配对。
