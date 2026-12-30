# 传输、跨平台 Bridge 与安全

更新日期：2026-08-11

## 结论

采用“一个逻辑协议、三种传输承载、一个跨平台 Bridge Core、两套原生 Platform Adapter、多个薄 Surface”。Wi-Fi 和 BLE 都是正式能力，USB 是开发/恢复通道。macOS 与 Windows 从第一阶段并行验收。

## 1. 传输拓扑

| 传输 | 主要用途 | 优点 | 约束 |
|------|----------|------|------|
| Wi-Fi WebSocket | 状态、控制、实时音频、OTA | 带宽高、双向流成熟 | 企业网络隔离、弱网、耗电较高 |
| BLE GATT | 低功耗在线、状态、控制、配网、受限网络回退、压缩/缓存音频 | 不依赖局域网互访 | 分片、吞吐和 OS 行为差异需实测 |
| USB | 调试、刷机、恢复、诊断 | 稳定、无需无线配对 | 不适合作为日常可穿戴连接 |

StopWatch 的 ESP32-S3 只支持 BLE，不支持 Bluetooth Classic，因此不采用 SPP 串口蓝牙。

## 2. Auto 链路策略

- `Auto` 默认优先选择当前质量、耗电和能力最合适的链路，而非无条件 Wi-Fi 优先。
- 可用 Wi-Fi 且需要实时语音/OTA 时提升为 Wi-Fi 主链路；空闲时可由 BLE 维持 Presence 和通知。
- Wi-Fi 被企业网络隔离时，BLE 无条件回退状态、控制和通知；语音缓存上传只有在该 Host 的音频 Capability Gate 通过后开放。
- 任一时刻只有一个 Command Leader。切换前完成会话握手、最后序列号对齐和未决命令恢复。
- 每条命令使用稳定 `requestId`；Bridge 持久化 WAL 和去重记录。重复请求可返回已知 ACK，但 Provider 接收后、ACK 持久化前崩溃的情况必须进入 `Ambiguous`，不得声称端到端 Exactly once。

### 已验证的企业访客网络约束（2026-08-12）

在一个启用了无线客户端隔离的企业访客网络上实测：StopWatch 可完成 WPA2 认证、DHCP 并访问网关，但同一子网内 Watch→Mac TCP 超时，Mac→Watch ARP 无法完成；Bridge 监听、本机防火墙、LAN loopback 与 mDNS 发布均正常。这是企业访客网络常见的无线客户端隔离的可复现实例，证明“已连接 Wi-Fi”不能等价为“可连接本地 Bridge”。Auto 模式需要把连续本地 connect timeout 判定为链路不可用并转入 BLE，不能提示用户反复修改 Wi-Fi 密码。

## 3. 逻辑协议

逻辑层定义以下包类：

```text
hello / capabilities / auth
snapshot / event / ack
command / command_result
audio_begin / audio_chunk / audio_end / audio_status
resource_manifest / resource_chunk
host_list / host_select / controller_lease
attention_list / attention_ack / outbox_status
ping / pong / error
```

建议使用紧凑二进制编码（CBOR 或 Protobuf 二选一后由技术 Spike 决定），外层统一包含：

```text
protocolVersion, messageType, requestId, sessionId,
sequence, leaseEpoch, timestamp, payloadLength, authTag
```

WebSocket 可直接承载完整包；BLE 按协商 MTU 分片并在应用层重组；USB 使用长度前缀帧。调试工具可把二进制消息转换为 JSON，但 JSON 不作为 BLE 的唯一线上格式。

## 4. BLE GATT 草案

StopWatch 作为 Peripheral/GATT Server，Bridge 作为 Central/GATT Client：

| Characteristic | 方向 | 用途 |
|----------------|------|------|
| Control RX | Bridge → Watch | 命令、ACK、配置，可靠 Write/Indicate 策略 |
| Event TX | Watch → Bridge | 交互、状态请求、通知 |
| Audio RX | Watch → Bridge | 分片音频，Write Without Response/流控 |
| Resource | 双向 | 词典摘要、主题资源、诊断，低优先级 |
| Device Info | Bridge 读 | 版本、电量、能力、协议版本 |

状态/控制 V1 先冻结以下最小 GATT 契约；音频和 Resource UUID 仍需吞吐 Spike 后冻结：

| 项目 | V1 值 |
|------|-------|
| Service | `7d2ea28a-f7bd-485a-bd9d-92ad6ecfe93e` |
| Request | `7d2ea28b-f7bd-485a-bd9d-92ad6ecfe93e`，Watch→Central，Notify；承载 Watch 发起的现有逻辑请求 |
| Response | `7d2ea28c-f7bd-485a-bd9d-92ad6ecfe93e`，Central→Watch，Write；承载 Bridge 返回的现有逻辑响应 |
| 名称 | `VibeCoding-` + hardware ID 末 6 位大写十六进制；只用于发现，不作为身份凭据 |
| MTU | Watch preferred 256；Central 使用运行时 maximum write length，禁止固定假设 |
| 应用层 | 现有 16-byte Fragment + BLE AES-256-GCM Secure Record + HMAC Envelope |

系统 GATT characteristic 不声明为“仅系统加密后可访问”，以避免换 Mac/Windows 时依赖不可移植的系统 bond；真正授权由首次 USB Security2 配对得到的 per-device auth key、BLE secure record 和现有 HMAC/Lease/replay guard 完成。未持有设备 key 的 Central 即使发现、连接和写入，也只能得到统一失败或断开，不能读取 Snapshot 元数据。

## 5. 音频链路约束

16 kHz、16-bit、mono 原始 PCM 是 256 kbit/s，尚未包含 GATT/ATT 开销。BLE 语音不能假设在所有电脑上以原始 PCM 实时稳定传输。

握手应声明：

- 采样率、位深、声道；
- Codec（PCM、IMA ADPCM 等候选）；
- 实时流或 Store-and-forward；
- 最大分片、窗口、丢包重传和校验能力。

建议优先验证低复杂度 IMA ADPCM 与“录音后快速上传”，并与 PCM、一个高压缩候选做同一基准；是否采用 Opus/LC3 由 ESP32 CPU、内存、质量、功耗和许可证实测决定，不在需求阶段拍板。

PTT 音频先进入 PSRAM Ring Buffer，边采集边编码，不反复写入 Flash。Wi-Fi 可实时流；BLE 默认 Store-and-forward、Credit-based 流控和分片校验。音频上传期间只允许一个高流量数据面，另一无线只维持必要控制或暂时休眠。

BLE 正式音频能力要求 100 次 30 秒跨平台真机测试达到：成功率 ≥99.5%、松键到预览 P95 ≤12 秒、静默损坏为零、关键 Token 准确率相对 USB/WAV 下降不超过 5 个百分点。未通过就不在 Capability 中公布，不能用桌面宏代替。

## 6. Bridge 分层

```text
Desktop Shell / Tray / Config UI
          │
Bridge Core (protocol, sessions, routing, policy, logs)
          │
  ┌───────┼──────────┬──────────────┐
Transport Adapters  Provider Adapters  Voice Adapters  Surface Adapters
  │                   │                 │               │
macOS/Windows      Codex/Claude       ASR/Refiner     Watch/Web/TUI
Platform Adapters: BLE, credentials, notifications,
autostart, process discovery, paths, sleep/wake
```

Bridge Core 不直接调用 Keychain、DPAPI、Core Bluetooth、WinRT、LaunchAgent、Task Scheduler 或 WSL 路径转换；这些必须由 Platform Adapter 封装并通过契约测试。

Bridge Core 还负责 Event Store、Session Projection、Attention、Outbox 和 Controller Lease。Surface 只接收裁剪后的快照和当前可用动作，不能直接持有 Provider 进程句柄或认证状态。

### 桌面会话聚焦

Task/Notification 点击发送非副作用导航命令 `desktop.session.focus`，目标固定包含 `hostId / provider / sessionId`。Bridge 依次校验：

1. 目标 Host 必须是本机；
2. Session 必须精确存在，且 `connectivity` 不为 `offline`。**不要求 `managed`，也不要求 `online`**——聚焦是导航而非写入，不该要写权限；而 `stale` 只表示"没有 App Server 加载着这个 thread"，不是可达性，深链本来就能打开未加载的 thread。这两个条件曾把整条链路永久关死（发现只产 observed/importable，且 17/17 个 Codex 会话都是 stale）；
3. 当前 Provider 必须注册经过验证的 Desktop Focus Adapter；
4. Adapter 执行失败或官方无入口时返回 `unsupported/failed`，不得退化为坐标点击、模糊窗口标题匹配或静默新开会话。

**Codex（已实现并真机验证）**：`codex://threads/<threadId>`。这是桌面应用自身发布的链接格式——「复制链接」写入剪贴板的就是它，handoff 模板同样以它替换 `{{ thread_url }}`。thread id 即 `thread/list` 的 `id`，无需映射；拼 URL 前先过 bare-identifier 校验，避免构造出的 id 跳到 `codex://settings/connections` 之类的别的路由。注意 **App Server 不是可行入口**：其方法表中没有任何 GUI 导航方法，且 Bridge 自行 spawn 的 `codex app-server` 与运行中的桌面应用并非同一实例。

**Claude（保持未配置）**：`claude agents --json` 报告的 CLI 会话多数由 Claude Desktop 托管（父进程为 Claude.app、无 tty）。Claude Desktop 在 `~/Library/Application Support/Claude/claude-code-sessions/<org>/<user>/local_*.json` 存有 `cliSessionId ↔ local_<uuid>` 映射与真实标题（标题已被 Task 列表采用），但**没有可寻址单个本地会话的外部入口**：`claude://code/<id>` 的 id 校验为 `/^(cse|session)_/`，`local_` 前缀被实测拒绝（`unrecognized code path`），且 handler 另有 Statsig 门控；`/epitaxy/<sessionId>` 是真实的应用内路由但从 `claude://` 抵达不了；亦无本地 daemon/socket 控制面。因此返回 `unsupported`，而不是只把应用调到前台就假装跳转成功。终端内运行的 CLI 会话（有 tty）可由后续 PTY/终端适配器处理，官方 CLI 支持 `--resume` 与 `claude attach <id>`。

### Task 列表标题的三层来源

会话列表存在的意义是"挑一个切过去"，所以标题必须可读：

1. **Claude Desktop 标题** — `claude-code-sessions/**/local_*.json` 的 `title`，最准；
2. **transcript 首条真实用户消息** — `~/.claude/projects/**/<sessionId>.jsonl`，滤掉 `<local-command-caveat>` 等包装与 `This session is being continued from…` 续接前言（否则每个续接会话标题相同）；
3. **CLI 昵称** — `agent.name`，如 `m5-stopwatch-47`，只描述进程不描述会话，作最后兜底。

三层全部为只读，不写入任何 Provider 的本地状态。

## 7. 多主机与发现

设备保存非敏感 Host Profile：`hostId / 显示名 / 平台 / 信任公钥 / 最近传输 / 最近连接`。个人 Mac 与受限企业环境中的 Windows 可以同时存在，但一次只有一个 Active Host 接收写操作。

- 首次连接使用二维码/短码和应用层密钥配对。
- BLE 广播可发现附近已配对 Host；Wi-Fi 使用 mDNS/受认证的发现响应，不把固定 IP 编译进固件。
- Host Picker 显示在线、平台、当前任务数和最近连接；切换需要确认并刷新完整 Snapshot。
- 跨机器聚合属于后续能力，Worker 必须主动出站连接主 Bridge；默认不开放反向入站控制。
- 企业网络禁用 mDNS/UDP 时可手动输入地址；系统策略禁用 BLE 时使用 USB/localhost 并在 Capability Report 明确原因。Windows 安装前必须探测蓝牙策略、WSL/Git Bash、权限、VPN/防火墙和睡眠能力。

## 8. macOS/Windows 测试矩阵

| 维度 | macOS | Windows |
|------|-------|---------|
| BLE | Core Bluetooth | Windows GATT Client API |
| 凭据 | Keychain | DPAPI/Credential Manager |
| 自启动 | 原生登录项/LaunchAgent | Startup/Task Scheduler/安装器策略 |
| Provider 运行 | 原生进程 | 原生、Git Bash、WSL 1/2 |
| 路径 | POSIX | Win32、Git Bash、WSL 路径映射 |
| 睡眠恢复 | sleep/wake、蓝牙重连 | Modern Standby/锁屏/蓝牙重连 |

CI 要分别构建签名候选包；硬件在环测试至少覆盖一台 Mac 和一台 Windows 电脑的配对、断线、睡眠、切换和 BLE 音频。

## 9. 安全

- 系统 BLE 配对不是唯一信任根；首次配对用短码/二维码确认并复用 ESP-IDF Protocomm Security 2 的 SRP6a/AES-GCM 建立设备身份。
- Bridge 保存设备身份并允许撤销；固件使用 HMAC 保护的加密 NVS 保存最小设备密钥，不保存 Provider/ASR 凭据。
- Wi-Fi 禁止明文 `ws://`；Wi-Fi 与 BLE 会话均使用认证加密、短期会话密钥、单调计数器、防重放和协议降级保护。
- Bridge 的 Provider 接口只监听本机；设备永不直接连接 Codex App Server/Claude CLI。
- 传输日志默认不记录音频内容和完整 Prompt，可用 requestId 诊断。
- Controller Lease 将电脑、StopWatch 和未来手机的写权限互斥；设备失去 Lease 后不得自动发送 Outbox。
- 发现协议只返回最小元数据；未配对客户端不能获取会话、项目、Provider 或用量信息。
- Watch 支持 Reject、Interrupt、Approve Once 与当前 Managed 会话的 Approval All。审批决策必须绑定 request/item/turn/session、Lease epoch 和 Provider 可用决策；Approval All 有明确到期与撤销。生产固件要求 Secure Boot v2、Flash Encryption、签名 OTA、首启自检回滚与 anti-rollback，开发和生产锁定设备分开。

### 已实现的传输核心

- `bridge/src/protocol/bridge-envelope.ts`：版本化 Envelope、HMAC-SHA256、canonical payload、大小上限和 `Session + Lease epoch + sequence` replay guard。
- `bridge/src/protocol/fragment.ts`：16-byte 分片头和有界回组，供 BLE 小 MTU 与 Wi-Fi 大帧共用。
- `bridge/src/transport/transport-adapter.ts`：Transport-neutral frame contract 与内存一致性适配器。
- `bridge/src/transport/authenticated-session.ts`：sequence、分片、验签、Session 绑定和重放拒绝。
- `bridge/src/service/watch-exchange-service.ts`：已配对设备的 `hello`、`snapshot.request` 和验证后 `command` 交换。
- `bridge/src/transport/https-watch-server.ts`：HTTPS-only `POST /v1/watch/exchange`；未知设备、畸形、篡改和 replay 输入统一 fail closed。
- `bridge/src/runtime/`：显式 TLS/监听配置、严格设备注册表、唯一 Controller Watch、运行期 lease 与 Host/Session/Provider 命令路由。
- `bridge/src/providers/claude/permission-hook-*`：Claude 官方 `PermissionRequest` Hook 的独立回环入口；只绑定 `127.0.0.1`、要求单独 256-bit Token，按官方 `decision.behavior/updatedPermissions/message/interrupt` 返回审批结果。Approval All 只把 Claude 提供的建议降级为 `destination: session`，不改写项目或用户设置。
- `firmware/.../watch_bridge_receiver.*`：后台 Wi-Fi Station/HTTPS client、CA + hostname 校验、Envelope/HMAC、固定 DTO、指数退避和最后有效快照保留；未配对时不启动网络。

HTTPS 服务默认只绑定 loopback，并拒绝特权端口。局域网监听必须由 Host 显式配置，同时要求手表持有匹配的 CA/固定证书与设备独立密钥；不存在生产明文模式。

### 当前配对实现（2026-08-12）

- 真机 USB + Protocomm Security2 配对和加密 Wi-Fi 配置已通过 live HIL；Watch CONNECTION 达到 `ONLINE`，Bridge 捕获到真实 TLS/HMAC Snapshot 交换。
- 设备配置已升级为最多三个有界 Host Profile；每个 Host 保存独立 URL、TLS CA、session/auth key 和显示名，active index 原子切换。旧单 Host 配置自动迁移。
- 新增电脑不覆盖原电脑，也不要求重复保存已有 Wi-Fi；Watch 的 Computers 列表负责选择 active Host，切换时创建新 lease 并清理旧 Host 的界面快照。
- 桌面配对 CLI 会在无歧义时自动检测 USB 和 LAN，短码/密码隐藏输入；配对后日常 `bridge:start` 自动读取当前用户 runtime config。
- 当前 TLS/registry/runtime 文件权限为当前用户私有；Keychain/Credential Manager 和生产 NVS Encryption/Secure Boot 仍属于发布门，不在开发真机上不可逆烧写 eFuse。
- Claude Hook 运行 `bridge:claude-hook-config` 一次生成当前用户私有的 `claude-hook.json` 与独立 Token，并输出可合并到 Claude `settings.json` 的完整 `PermissionRequest` 片段；Bridge 重启自动加载。片段使用 Claude 官方无 shell 的 `command + args` exec form，因此带空格路径在 macOS/Windows 上无需额外转义；Prompt/工具输入只经 stdin 与本机回环，不进入命令行参数。macOS 位于 Application Support，Windows 位于 `%LOCALAPPDATA%`，均不要求管理员权限；Claude 内运行 `/hooks` 可核验是否生效。
- `bridge:doctor` 只读验证 Node/平台、TLS runtime、Watch registry、Voice、Claude Hook 与 USB 状态，不输出任何凭据或 Session ID；核心 Bridge READY 与可选能力 Missing 分开呈现。
- `bridge:autostart` 默认只预览；显式安装前要求 Doctor 核心 READY。macOS 写当前用户 `~/Library/LaunchAgents` 并设置失败重启/30 秒节流，Windows 写当前用户 `shell:startup` 对应目录，不要求管理员权限，也不会立即启动、停止或重启 Bridge。

## 10. 一手资料

- [ESP32-S3 Bluetooth LE overview](https://docs.espressif.com/projects/esp-idf/en/stable/esp32s3/api-guides/ble/overview.html)
- [ESP HTTP Client HTTPS verification](https://docs.espressif.com/projects/esp-idf/en/stable/esp32s3/api-reference/protocols/esp_http_client.html)
- [ESP-IDF Bluetooth LE API](https://docs.espressif.com/projects/esp-idf/en/latest/esp32s3/api-reference/bluetooth/bt_le.html)
- [ESP32-S3 Wi-Fi/BLE RF coexistence](https://docs.espressif.com/projects/esp-idf/en/v5.0/esp32s3/api-guides/coexist.html)
- [ESP32-S3 Secure Boot v2](https://docs.espressif.com/projects/esp-idf/en/stable/esp32s3/security/secure-boot-v2.html)
- [ESP-IDF Protocomm Security](https://docs.espressif.com/projects/esp-idf/en/v5.1/esp32s3/api-reference/provisioning/protocomm.html)
- [Apple Core Bluetooth / CBCentralManager](https://developer.apple.com/documentation/corebluetooth/cbcentralmanager)
- [Microsoft Bluetooth GATT Client](https://learn.microsoft.com/en-us/windows/apps/develop/devices-sensors/gatt-client)
- [OpenAI Codex Windows sandbox](https://openai.com/index/building-codex-windows-sandbox/)
- [Claude Code setup / Windows](https://docs.anthropic.com/en/docs/claude-code/getting-started)
