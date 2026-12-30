# Watch 实时数据快照

## 目标

Bridge 以同一个版本化 payload 向 Simulator、Wi-Fi 与 BLE Surface 提供 Codex/Claude 状态。快照只包含桌面端拥有的事实，不覆盖 StopWatch 本地的时间、电量、充电状态、当前页面或尚未提交的交互。

当前协议版本：`0.1.0`。

## 数据边界

`WatchDataSnapshot` 包含：

- `generatedAt`：Bridge 生成时间；
- `controllerLeaseEpoch`：当前 Watch 持有的桌面写权限租约；只读/非 Controller Watch 为 0；
- `providers.codex / providers.claude`：Attention 数量、运行数量、可验证额度和 Pet Profile；
- `tasks`：带 `hostId / provider / sessionId` 的真实会话行；
- `notifications`：Bridge 已裁剪为最近 24 小时的审批历史；
- `approval`：当前待处理审批及 `Approval All` 能力。

明确不包含：

- 手表时间、电量、充电状态；
- 当前 Provider、页面、选中行；
- 录音计时、ASR 草稿本地编辑状态；
- Provider/ASR 凭据、项目文件或进程句柄。

## 当前实现

- Schema 与输入校验：`shared/watch-ui/snapshot.ts`
- Bridge 投影：`bridge/src/ui/watch-data-snapshot.ts`
- UTF-8 JSON 编解码：`bridge/src/protocol/watch-data-snapshot.ts`
- BLE/Wi-Fi 共用分片：`bridge/src/protocol/fragment.ts`
- Watch 状态合并：`shared/watch-ui/reducer.ts` 的 `snapshot.apply`
- 本地实时预览：Simulator 开发服务的 loopback-only `/api/watch-snapshot`
- 可复用实时数据源：`bridge/src/service/live-watch-snapshot.ts`
- 已认证设备交换：`bridge/src/service/watch-exchange-service.ts` 与 HTTPS-only `/v1/watch/exchange`
- 真机固定 DTO/decoder：`firmware/vibecoding-stopwatch/main/apps/app_vibe_coding/watch_bridge_state.*`
- 真机认证 Envelope：`watch_bridge_canonical.*` 与 `watch_bridge_envelope.*`
- 真机后台 Wi-Fi/HTTPS receiver：`watch_bridge_receiver.*`
- 桌面运行入口与设备注册表：`bridge/src/runtime/`

本地预览每 5 秒请求一次快照。请求失败时保留最后一份有效状态，不清空 Task，也不恢复伪造演示值。未取得官方或可验证额度时显示 `N/A`。

## 已验证

- Codex App Server 与 Claude CLI 并行发现可投影为统一 Session/Task；
- JSON 快照可编码、按 BLE 尺寸分片、乱序回组并严格解码；
- 合并快照不会覆盖手表自己的页面、电量与充电状态；
- 实际 Simulator Task 页面已显示本机 Codex 会话标题；
- 开发端点默认仅绑定 `127.0.0.1`，不向局域网暴露本机会话标题。
- 真机固件已删除 Provider/Quota/Task/Notification 的静态演示行；未配对时显示 `0 / N/A / 空列表`，完整认证快照才会原子替换状态；页面关闭不停止后台 Receiver。
- 设备 decoder 与 Bridge 共同限制为 16 Tasks、16 Notifications、8 Pet phrases；Provider 汇总仍基于完整会话集合。
- 真机未配对安全门已通过构建、App-only 刷写与启动 HIL，未配置时不启动 Wi-Fi 或开放配置 AP。
- 真机 Task/Notification focus 与 Reject/Interrupt/Approve/Approval All 已进入固定队列和认证 `command` Envelope；ACK 未确认时不自动重放副作用命令。

## 仍待实现

真机 Wi-Fi Surface、CA/hostname 校验、HMAC、防重放、有界解码、原子状态和断线保留已经落地。仍需在正式配对边界下完成：

1. Protocomm Security 2 / BLE 配对流程，把 CA、设备密钥和 Host 地址写入受保护存储，并完成 live HTTPS HIL；
2. NimBLE GATT snapshot/command characteristics；
3. Codex/Claude Managed Session Provider Adapter 与 pending approval broker 的 live 联调；
4. 加密 NVS、Secure Boot/Flash Encryption 生产烧录演练，以及 payload/断线/睡眠/功耗 HIL。

在安全配对和桌面 Host 运行时完成前，不把 Simulator 的 loopback HTTP 端点当作真机传输方案，也不通过当前焦点粘贴或 USB 串口临时协议冒充正式 Bridge。
