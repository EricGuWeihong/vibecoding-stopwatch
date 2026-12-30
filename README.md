# VibeCoding StopWatch

把 [M5Stack StopWatch](https://docs.m5stack.com/en/core/StopWatch) 圆屏手表变成 AI 编程助手的
「手腕遥控器」：在手表上看 Codex / Claude / DeepSeek Harness（DSH）的任务状态和用量，
处理审批请求，按住按键说话，把整理好的指令投递到电脑上对应的会话里。

> 非官方个人项目，处于持续开发中。

![VibeCoding StopWatch 界面总览：主页、任务、通知栏、提问、审批、语音录入](docs/images/readme/overview.png)

## 界面一览

<table>
  <tr>
    <td align="center" width="33%"><img src="docs/images/readme/home.png" width="240" alt="主页"><br><b>主页</b><br>当前 Provider 的宠物、左右用量弧线；宠物下方的胶囊显示未读和运行中的任务数</td>
    <td align="center" width="33%"><img src="docs/images/readme/tasks.png" width="240" alt="任务列表"><br><b>任务</b><br>按状态着色：橙 = 等你处理，红 = 异常，蓝 = 运行中或空闲，绿 = 完成；点按把电脑切到该会话</td>
    <td align="center" width="33%"><img src="docs/images/readme/notifications.png" width="240" alt="通知栏"><br><b>通知栏</b><br>ACTION（待你处理）/ COMPLETED（未读完成）/ EARLIER（历史）三组，点按即已读并跳转</td>
  </tr>
  <tr>
    <td align="center"><img src="docs/images/readme/question.png" width="240" alt="提问"><br><b>回答提问</b><br>DSH 的 <code>ask_user_question</code> 全屏弹出，直接在手表上选项作答</td>
    <td align="center"><img src="docs/images/readme/approval.png" width="240" alt="审批"><br><b>审批</b><br>意图标题 + 完整参数，按键 Reject / Approve，也可 Allow for Session 或中断任务</td>
    <td align="center"><img src="docs/images/readme/voice-review.png" width="240" alt="语音审阅"><br><b>语音输入</b><br>按住说话，识别并整理成指令，在手表上审阅后投递到选中的会话</td>
  </tr>
</table>

截图来自仓库内的 [466×466 模拟器](simulator/README.md)（按固件界面绘制，示例数据均为虚构），
可用 `python simulator/scripts/capture-readme.py` 重新生成；与真机相比字形宽度可能差 1–2 像素。

## 能做什么

- **任务与通知**：聚合 Codex、Claude、DSH 的会话，按「运行中 / 需要处理 / 完成 / 阻塞」显示；
  24 小时通知历史；点按任务把桌面聚焦到对应会话。
- **状态配色**：红色 = 异常，橙色 = 等你处理，绿色 = 完成，蓝色 = 信息；任务列表、通知和提醒用同一套颜色。
- **通知栏与已读**：未读的待办和完成通知集中在通知栏；点按一条即标为已读，并在电脑上切到对应会话
  （DSH 的「完成」通知同时在 DSH 里标为已读）；需要决定的审批和提问则直接在手表上打开。
- **审批**：在手表上对 Agent 的工具调用执行 Approve、Approve for Session（Approval All）、Reject、Interrupt。
  所有写操作都绑定到明确的主机 / Provider / 会话 / Controller Lease，不匹配即拒绝。
  审批以全屏卡片弹出，显示意图标题和完整参数；内容放不进手表时只能在电脑上处理。
- **回答提问**：DSH 的提问卡（`ask_user_question`、计划审阅）可以直接在手表上选择选项作答；
  过长的问题和选项以省略号缩短，需要自由输入或带审批意图的卡片仍回到电脑上处理。
- **语音输入**：手表录音 → Bridge 调用阿里云百炼实时语音识别 → 项目词典纠错 → 整理成指令 →
  在手表上审阅后投递到选中的会话。
- **用量弧线**：左右两条弧显示用量（见下文「两种使用方式」）。
- **宠物**：每个 Provider 一只像素宠物，可点按互动（见「素材与许可证」）。
- **两种无线传输**：Wi-Fi（HTTPS）和 BLE 都随标准固件提供，二者互斥运行。公司网络隔离客户端、
  手表连不到电脑时用 BLE；出厂默认 WI-FI ONLY，在手表 Settings → CONNECTION 切换
  （BLE 需先在电脑上配置 helper，见下文「快速开始」第 7 步）。
- **多主机**：一块手表最多保存 3 台电脑的 Host Profile（例如个人 Mac 和受限企业环境中的 Windows），
  明确显示当前控制哪台电脑。
- **DeepSeek Harness 0.4**：DSH companion 插件适配 DSH Desktop 0.4（`>=0.4.0-rc.1 <0.5.0-0`）。
- **466×466 交互模拟器**：在浏览器里预览和调试全部界面，与 Bridge 共用同一套状态模型。

## 硬件

- M5Stack StopWatch（C152）：ESP32-S3R8，16 MB Flash / 8 MB PSRAM，1.75 英寸 466×466 圆形 AMOLED，
  触摸、两个按键、麦克风、扬声器、振动马达。详见 [官方硬件与开发文档](docs/hardware/official-docs.md)。
- 一台运行 Bridge 的电脑：macOS 或 Windows 11（不需要管理员权限），Node.js ≥ 24。

固件在 M5Stack 官方 UserDemo 的基础上**新增一个 VibeCoding 应用**，原有应用全部保留；
同时长按 A+B 可随时回到原生主菜单。

## 架构概览

```text
 StopWatch（ESP-IDF 固件）
     │  Wi-Fi：HTTPS + 设备密钥（配对时钉住的自签 CA）
     │  BLE：GATT 之上应用层双向认证（X25519）+ AES-256-GCM 记录层
     │  USB：仅用于配对（ESP-IDF Security2）
     ▼
 Bridge（Node.js，电脑端，当前用户权限）
     ├─ Codex：Codex App Server（会话发现、审批、用量）
     ├─ Claude：Claude CLI / Claude Desktop 本地会话、PermissionRequest Hook、OAuth 用量
     ├─ DSH：integrations/dsh-companion（DeepSeek Harness Desktop 插件，仅监听 127.0.0.1）
     └─ 语音：阿里云百炼 ASR + 指令整理模型
```

凭据、项目文件和对话内容都留在电脑端；手表只拿到经过裁剪的快照（标题、状态、计数）。
详见 [传输、跨平台 Bridge 与安全](docs/architecture/transport-and-bridge.md)、
[Watch 实时数据快照](docs/architecture/watch-data-snapshot.md)。

| 目录 | 内容 |
|---|---|
| [bridge/](bridge/README.md) | 电脑端 Bridge、配对 CLI、刷写安全工具、测试 |
| [firmware/](firmware/README.md) | ESP-IDF 固件工作区（`vibecoding-stopwatch/`）与构建记录 |
| [integrations/dsh-companion/](integrations/dsh-companion/README.md) | DeepSeek Harness Desktop 插件 |
| [simulator/](simulator/README.md) | 466×466 浏览器模拟器 |
| [shared/watch-ui/](shared/watch-ui/) | Bridge 与模拟器共用的状态模型 |
| [docs/](docs/README.md) | 设计、架构、开发与验收文档 |

## 快速开始

下面只列顺序，细节以各文档为准。

1. **安装依赖**：`pnpm install --frozen-lockfile`，然后 `node --test bridge/test/*.test.ts` 确认环境可用。
2. **构建固件**：按 [firmware/README.md](firmware/README.md) 准备 ESP-IDF v5.5.4，
   在 `firmware/vibecoding-stopwatch/` 中拉取组件并 `idf.py build`。
3. **刷写前先备份**：`pnpm firmware:backup -- --port <串口>` 生成整片 flash 备份（只保存在本机）。
4. **审查后刷写**：`pnpm firmware:review` 生成哈希锁定的候选，`pnpm firmware:flash` 默认 dry-run，
   确认 MAC 与 SHA-256 后才写入应用分区。见 [固件开发与真机刷新安全门](docs/development/firmware-safety-gates.md)。
5. **配对**：手表上打开 `VibeCoding → Settings → Computers → Add Computer`，电脑上运行
   `pnpm bridge:pair`（USB 连接，一次性 code 和 Wi-Fi 密码只在本地终端隐藏输入）。
6. **启动 Bridge**：`pnpm bridge:start`；`pnpm bridge:doctor` 检查各项配置。
   在需要 HTTP 代理的网络环境下，用 `tools/vibecoding.sh start` 启动（它会让 Node 读取代理环境变量）。
7. **可选**：
   - 语音：`pnpm bridge:voice-config`，见 [语音、ASR、词典与指令整理](docs/architecture/voice-and-asr.md)；
   - Claude 审批：`pnpm bridge:claude-hook-config`；
   - DSH：构建并安装 [dsh-companion](integrations/dsh-companion/README.md)；
   - BLE：手表出厂默认 WI-FI ONLY。在电脑上构建并配置 BLE helper（见 [bridge/README.md](bridge/README.md#ble)）后，
     在手表 Settings → CONNECTION 选 BLE ONLY 或 AUTO 启用；
   - 开机自启：`pnpm bridge:autostart`（预览）/ `-- --install`。

更多命令见 [bridge/README.md](bridge/README.md)。

## 两种使用方式：订阅额度 / API key

手表左右两条弧显示用量，来源取决于你怎么用这些 Agent：

- **订阅账号**：Bridge 读取 Provider 自己报告的额度窗口（例如 Codex 的周/月额度、Claude 订阅用量），
  弧线表示剩余比例。Provider 不提供可靠数据时显示 `N/A`，不推算百分比。
  见 [Codex 账户用量](docs/architecture/codex-account-usage.md)。
- **API key / 网关模式**：没有订阅额度可显示时，Bridge 从本机日志（Codex rollout、Claude Code 会话记录、
  DSH cost-meter 插件账本）统计 token，按公开标价**估算**花费：左弧为近 30 天、右弧为近 7 天逐日，
  手表上标 `EST`。这是估算值，不是账单。日志只读取数字、模型名和时间戳，不读取对话内容。

## 本地私有素材覆盖

公开仓库只包含自制或可再分发的宠物。如果你想在**自己的手表**上把 Claude 宠物换成别的形象
（例如你有权使用的其他角色），不需要改动仓库：

1. 把素材转换成 100×140 的 GIF（格式参考 `firmware/vibecoding-stopwatch/tools/convert_dsh_whale_pet.py`），
   生成 C 数组文件，符号名必须是 `pet_claude_local`；
2. 放到 `firmware/vibecoding-stopwatch/main/assets/images/local/pet_claude_local.c`
   （`local/` 目录被 `.gitignore` 忽略，永远不会被提交）；
3. `idf.py reconfigure`（或 `fullclean`）后重新构建。

CMake 检测到该文件时会编译它、定义 `VIBECODING_LOCAL_CLAUDE_PET=1` 并去掉内置的猫头鹰；
固件随后用它显示 Claude 宠物。asset id（`claude.buddy.default`）不变，Bridge 不需要任何改动。
文件不存在时，构建结果与公开仓库完全一致。详见
[状态、通知、宠物与续航](docs/architecture/state-pets-and-power.md#内置宠物与许可证)。

## 素材与许可证

- **代码**：[MIT](LICENSE)，`Copyright (c) 2026 EricGuWeihong`。
- **固件基线**：M5Stack StopWatch UserDemo，MIT，原许可证保留在
  [firmware/vibecoding-stopwatch/LICENSE](firmware/vibecoding-stopwatch/LICENSE)，上游文件保留 M5Stack 版权头。
- **宠物素材**（均**不可商用**），详见 [LICENSE-ASSETS.md](LICENSE-ASSETS.md)：
  - Claude 像素猫头鹰、Codex 红熊猫：作者自制，CC BY-NC 4.0；
  - DSH 鲸鱼娘：CC BY-NC-SA 4.0，动画来自 [dsh-pet](https://github.com/PC2005-cloud/dsh-pet)，
    角色为社区对 DeepSeek「大肥鱼」的二次创作（非官方），原型「溟月」作者 B 站 @上善无形，
    女仆设计 B 站 @ZipZipPipe。
- **第三方组件、字体与 npm 依赖**：见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 商标声明

Claude、Anthropic、Codex、OpenAI、DeepSeek、M5Stack 等是各自权利人的商标。
本项目为非官方个人项目，与上述公司无关联，也未获得其认可或赞助。

## 安全

漏洞请通过 GitHub Security Advisories 私密报告，不要公开提 Issue。威胁模型（已配对手表的权限、
手表丢失后的撤销、本地 token、BLE 与固件加密现状）见 [SECURITY.md](SECURITY.md)。

## 文档

从 [文档总索引](docs/README.md) 开始。常用入口：

- [需求与建议方案](docs/product/requirements-and-proposal.md) · [产品决策记录](docs/product/decision-log.md)
- [传输、跨平台 Bridge 与安全](docs/architecture/transport-and-bridge.md) · [BLE 本地回退传输生命周期](docs/architecture/ble-transport-lifecycle.md)
- [Watch NVS Host Profile 存储](docs/architecture/watch-nvs-profile-storage.md)
- [语音、ASR、词典与指令整理](docs/architecture/voice-and-asr.md)
- [状态、通知、宠物与续航](docs/architecture/state-pets-and-power.md)
- [固件开发与真机刷新安全门](docs/development/firmware-safety-gates.md) · [全功能验收矩阵](docs/development/full-function-acceptance-matrix.md)
- [社区项目功能矩阵](docs/research/community-feature-matrix.md)
