# Security Policy

## 报告漏洞

请**不要**在公开 Issue、讨论区或 Pull Request 中披露漏洞细节。

请使用 GitHub 的私密漏洞报告：在本仓库的 **Security → Advisories → Report a vulnerability**
提交（GitHub Security Advisories）。报告中请尽量包含：受影响的组件（Bridge / 固件 / DSH companion /
Simulator）、版本或提交、复现步骤、影响评估，以及你是否希望在致谢中署名。

这是一个个人维护的业余项目，没有 SLA。收到报告后会尽快确认，并在修复发布后公开 Advisory。

## 支持范围

只维护默认分支的最新代码。

## 威胁模型要点

在评估问题时请参考以下前提。

### 已配对的手表 = 一把键盘 + 审批权

配对后的手表可以：把语音整理后的文字输入到电脑上被选中的 Codex / Claude / DSH 会话；对待审批的
工具调用执行 Approve / Approve for Session（Approval All）/ Reject / Interrupt；聚焦桌面会话。
因此**持有已配对手表的人，等同于拥有这台电脑上的一把键盘和这些 Agent 的审批权**。设计上的约束：

- 配对需要 USB 物理连接 + 手表上显示的一次性 code（ESP-IDF Security2 / SRP6a）；
- 每台设备有独立密钥，Bridge 注册表中至多一台设备拥有控制权（Controller Lease）；
- 写命令绑定到明确的 host / provider / session / lease epoch，不匹配即拒绝（fail closed）。
- 手表上的 DSH 审批显示意图标题（如「执行命令 · 会话名」）和**完整参数**：先是操作本身（命令 / 路径 / URL），
  后面是其余全部参数（紧凑 JSON，只省去 agent 自己写的 `description` 说明）。完整内容放不进手表的
  512 字节详情栏时，这条审批不在手表上提供，只能在电脑上批准或拒绝（Codex 审批同样如此）；审批决定绑定到
  完整上下文的哈希，回答前重新核对。
- 手表可以回答 DSH 的提问卡（`ask_user_question` / 计划审阅）：问题、选项、详情超长时会以省略号缩短；
  带审批意图的卡片不可在手表上回答，只能在电脑上处理。

### 手表丢失时如何撤销

在每台配对过的电脑上运行：

```sh
pnpm bridge:devices                 # 查看已配对的手表 id
pnpm bridge:unpair --device <id>    # 撤销这一块手表
pnpm bridge:unpair --all            # 或撤销全部
```

运行中的 Bridge 会在下一次鉴权前重新读取设备注册表，撤销立即生效，无需重启。撤销删除的是该设备的
配对密钥；TLS 证书不轮换（证书私钥从不离开电脑）。

### 同一用户的本地进程

DSH companion 插件与 Bridge 之间使用一个本地 token 文件（例如 Windows
`%LOCALAPPDATA%\VibeCoding\deepseek-harness-companion.token`）。该文件只对当前用户可读，但**任何以同一
用户身份运行的进程都能读到它，从而获得与手表相同的审批能力**。本项目不防御已经以你的用户身份运行的
恶意程序；这与它们本来就能直接操作你的 Agent 是同一个信任边界。

特别注意 **Agent 本身**：Codex / Claude / DSH 里运行的 agent 也以你的身份执行命令。请在各工具的沙箱或
权限设置中拒绝 agent 读取上述目录（具体做法见 DSH companion 部署文档），并且不要把 token 放进环境变量
（0.1.8 起插件拒绝从环境变量读取）。插件与 Bridge 之间使用双向挑战-应答，token 本身不在本机网络上传输，
因此抢占 `127.0.0.1:27971` 端口的进程拿不到 token。

其他本地凭据的保护方式：百炼 API key 在 Windows 上用 DPAPI（当前用户）加密保存；设备注册表中的配对密钥、
Bridge TLS 私钥、Claude hook token 以仅当前用户可读的文件（Windows ACL / POSIX 0600）保存。DPAPI 防的是
文件副本外流（备份、同步盘、磁盘镜像），不防同一用户的进程。BLE helper 的 SHA-256 校验只防误替换或损坏，
不防同权限进程在校验与启动之间替换文件。

### BLE 传输

默认固件包含 BLE 传输，但手表出厂默认 **WI-FI ONLY**，只有在手表 Settings → CONNECTION 选 BLE ONLY
或 AUTO 时才会启动 BLE。

**验证范围**：Windows 11 上经作者约一个月日常使用（单表单机，企业隔离网络）；macOS helper 仅做过早期
短时验证，未经长期验证；BLE 关闭路径、功耗、多主机切换未做系统性验证。

**安全设计**：每次 BLE 连接先在 GATT 之上做应用层双向认证（X25519 临时密钥，以配对密钥认证），按连接、
按方向派生 AES-256-GCM 记录层密钥；未完成握手前不收发任何业务数据。

**已知风险与限制**：

- 链路层仍接受 Just Works 配对（无 MITM 保护），但链路层配对不授予任何权限：安全不依赖链路加密，
  所有业务数据都要通过上述应用层认证。
- 单连接槽：射程内的设备可以占用唯一的 BLE 连接槽造成拒绝服务（15 秒未完成握手即断开，之后可再次占用）。
- 可追踪性：广播包含固定的服务 UUID；扫描响应名 `VibeCoding-XXXXXX` 由配对密钥派生、不含硬件地址，
  但在重新配对之前保持不变，是一个稳定假名；蓝牙地址每次开机随机生成，但开机期间不轮换。
- Bridge 侧按名字找手表：附近同名的设备可能先被 helper 连上并占住它（认证会失败，但在它断开前真手表连不上）。
- BLE helper 的 SHA-256 校验只防误替换或损坏，不防同权限进程替换。
- 手表丢失后请按上文撤销配对。BLE 握手用的配对密钥是 Bridge 启动时读入的；撤销后 Bridge 仍会拒绝该手表的
  业务交换，但建议再重启一次 Bridge，让 BLE 握手也不再接受旧密钥。
- 本项目没有第三方安全审计。

协议细节见 [docs/security/protocol-security.md](docs/security/protocol-security.md)，切换行为见
[BLE 本地回退传输生命周期](docs/architecture/ble-transport-lifecycle.md)。

### 语音数据流向

语音在手表上录制，经 Bridge 上传到 **阿里云百炼（Model Studio / DashScope）** 做实时语音识别和
指令整理；API key 只保存在电脑端当前用户配置目录，不写入固件、源码或手表消息。不配置百炼时，
语音功能不可用，其余功能不受影响。

Bridge 只在本地暂存上传中的音频（spool）：单次录音上限 10 分钟；上传失败后保留的音频在
`VIBECODING_VOICE_SPOOL_MAX_AGE_MINUTES`（默认 30 分钟）后或总量超过 64 MiB 时删除。转写文本不写日志；
发给百炼润色模型的请求只包含转写文本，不包含主机名或会话标识。

### 固件存储加密

默认固件**未启用** flash encryption、NVS encryption 和 Secure Boot：能物理接触手表并读出 flash 的人，
可以取得其中保存的 Wi-Fi 凭据与配对密钥。

可选的 `firmware/vibecoding-stopwatch/sdkconfig.secure` 启用由 ESP32-S3 HMAC eFuse 保护的 NVS 加密：首次启动时
固件会**不可逆地**烧录 eFuse 密钥，启用后需要清空 NVS 并重新配对。它防的是离线读出 flash 与外泄的备份；
没有 Secure Boot 时，能物理接触手表的人仍可刷入自己的程序用同一密钥解密，因此手表丢失时请按上文撤销配对。
操作步骤与风险见该文件头部注释与 [firmware/README.md](firmware/README.md)。

### 其他

- 刷写工具默认 dry-run；执行时要求显式的 `--expected-mac` 与 24 小时内的整片备份清单中的 MAC、以及芯片实际 MAC
  三者一致，并比对审查清单（审查后 2 小时内有效）中的 SHA-256，只写应用分区。`firmware:backup` 默认写到当前用户的私有数据目录，
  备份含明文 NVS（配对密钥、Wi-Fi 密码），请不要分享；仓库不附带任何设备的备份。
- 两个依赖未公开接口的集成（Codex Desktop 本地管道、Claude OAuth 用量端点）默认关闭，见
  [bridge/README.md](bridge/README.md)。
- 固件构建依赖锁定到固定 commit / 精确版本，并校验 Git tree 与组件校验和。
- 仓库不包含任何密钥、证书或示例密钥；Bridge 拒绝全零或缺失的设备密钥。
