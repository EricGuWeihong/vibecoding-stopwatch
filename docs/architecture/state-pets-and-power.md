# 状态、通知、宠物与续航

更新日期：2026-08-11

## 1. 统一状态模型

Provider 原始事件先归一为正交维度，再折叠成四个主展示语义。四态只驱动 Pet/环境表现，不能覆盖诊断和操作语义：

```text
connectivity: online | stale | offline
execution: idle | starting | running | waiting | terminal
outcome: none | success | cancelled | error
attention: none | needs_user | needs_approval | blocked
delivery: draft | queued | dispatching | accepted | ambiguous | failed
ownership: managed | importable | observed
```

| 主语义 | 详细状态示例 | UI 行为 |
|--------|--------------|---------|
| Running | starting/thinking/tool_running | Provider 色脉冲、低干扰动画 |
| Needs input | waiting_user/waiting_approval | 环形闪烁、强提示振动 |
| Ready | completed | 实心未读点、完成振动 |
| Blocked | blocked | 警示图形、阻塞摘要 |

`cancelled`、`error`、`offline` 和 `ambiguous` 使用独立结果/连接/投递徽标，不能被四态吞掉。这四态与 Codex Pets 官方语义兼容，但本项目状态来自 Bridge，不读取 Codex App 的私有状态。

## 2. Provider 与状态的双编码

- Provider 颜色：Codex 蓝、Claude 橙。
- 状态编码：形状、动画、文字和振动。
- 两个 Provider 同时有事件时可同时显示两个点，当前选中目标使用外圈或标签强调。
- 全局优先级：Needs input > Blocked > Ready > Running；同级按最新事件排序。
- 色盲模式可把 Codex/Claude 点改为 `C` / `A` 字形或不同轮廓。

## 3. Attention Queue

- Needs input、Blocked、Ready 生成可确认的 Attention Item，多个会话排队而非覆盖。
- 同会话同原因在冷却窗口内去重；优先级升级仍立即通知。
- OS 焦点/最近输入只形成非权威 presenceHint。它只可延迟 Ready 和重复提醒的声音/振动；Needs input、Blocked、安全和 Ambiguous 必须立即入队且保留可见未读。
- 支持静音时段、Snooze、Provider 独立声音、每分钟振动预算和桌面/手表 ACK 同步。
- Codex/Claude 可使用不同音色，但音量、静音和无障碍模式由用户控制。
- 审批通知历史只保留最近 24 小时；Event Store 在写入和读取时都执行到期清理，Watch 只接收已过滤、按时间倒序的快照。

## 4. 信息页面与 App Shell

建议模块：

- Agent：活动会话、状态、Host/Provider/项目。
- Inbox：你的回合队列、事件摘要、Snooze/Open on Computer。
- Dashboard：额度、重置、Token/成本、模型、Todo/检查点。
- Pet/Clock：环境模式和宠物，不承载关键操作。
- Settings/Diagnostics：连接、音量、振动、亮度、功耗、版本和自检。

Budget 是 Experimental Presentation Adapter。数据必须带来源、时间和置信度；读取失败保留最后好值并标 Stale/Unknown，不把错误画成 0%。它不能触发任务控制、安全策略或自动切 Provider；未公开数据源变化时只关闭卡片。阈值采用穿越提醒和冷却，避免每次刷新都振动。

## 5. Pet Renderer

Pet Renderer 只消费 Provider/App Profile 中声明的资产和交互文案：

```text
provider, pet.assetId, pet.interactionPhrases,
displayState, selected, unread,
elapsed, batteryMode, theme, animationBudget
```

不消费完整 Prompt、项目文件或 Provider 凭据。Renderer 只能从已注册资源表按 `assetId` 取图；不能在绘制代码里把 Provider 映射到单一宠物，也不能用色相变换伪造另一角色。默认配置使用 `codex.pet.default`、`claude.buddy.default` 与 `dsh.pet.whale`，后续 App Profile 可覆盖。`dsh.pet.whale` 是社区二创的 DeepSeek「大肥鱼」鲸鱼娘（非 DeepSeek 官方形象；原型「溟月」出自 B 站 @上善无形，女仆版设计出自 B 站 @ZipZipPipe），动画取自 [dsh-pet](https://github.com/PC2005-cloud/dsh-pet)。形象授权 CC BY-NC-SA 4.0：仅限非商业使用，须署名，衍生作品以相同协议共享。资源由 `firmware/vibecoding-stopwatch/tools/convert_dsh_whale_pet.py` 生成：待机 `pet_dsh_whale`（挥手）与点按反应 `pet_dsh_whale_tap`（开心跳 + 爱心，播一遍后切回待机），两者共用同一套源到画布映射（`--scale 0.45 --center-x 320 --baseline-y 331 --canvas-height 144 --feet-y 142`，固件对鲸鱼娘上移 12 px 让脚与其他宠物对齐），为满足带 BLE 的标准固件的 512 KiB 分区余量，两段动画合计约 175 KB（待机 32 色、点按 40 色），并做了调色（饱和度 1.5、gamma 0.95、对比 1.2、亮度 0.9、锐化 40），蓝色明度接近网上流行原画，饱和度略高以免在手表上发灰。资源包包含 Sprite、帧率、状态映射、版权/许可证元数据和尺寸限制。

### 内置宠物与许可证

| Provider | assetId | 固件资源 | 来源与许可证 |
|---|---|---|---|
| Claude | `claude.buddy.default` | `pet_claude_buddy`（像素猫头鹰，4 帧轻微上下浮动） | 作者为本项目自制，CC BY-NC 4.0（不可商用）。由 `tools/convert_claude_buddy_pet.py` 从 `simulator/src/assets/claude-buddy.png` 生成；可用本地私有素材覆盖，见下文 |
| Codex | `codex.pet.redpanda`（未知的 `codex.pet.*` 一律回退到它） | `pet_codex_redpanda`（红熊猫，7 帧） | 作者自制，CC BY-NC 4.0（不可商用） |
| DSH | `dsh.pet.whale` | `pet_dsh_whale` / `pet_dsh_whale_tap` | 社区二创鲸鱼娘，CC BY-NC-SA 4.0（不可商用），署名见上 |

Bridge 读取 Codex 宠物配置时下发 `codex.pet.custom.<name>`；固件不认识的 Codex id 都回退到内置红熊猫，因此 Bridge 与固件的协议保持兼容。完整清单见仓库根目录 [LICENSE-ASSETS.md](../../LICENSE-ASSETS.md)。

**本地私有素材覆盖（Claude）**：把自己有权使用的 100×140 GIF 资源（与其他宠物相同的 C 数组格式，符号名 `pet_claude_local`）放到 `firmware/vibecoding-stopwatch/main/assets/images/local/pet_claude_local.c`。该目录已被 `.gitignore` 忽略，永不提交。`main/CMakeLists.txt` 检测到这个文件时才编译它、定义 `VIBECODING_LOCAL_CLAUDE_PET=1`，并不再编译内置猫头鹰；固件 `resolvePetAsset` 随之改用覆盖素材。文件不存在时行为与公开仓库完全一致。增删该文件后需要 `idf.py reconfigure`（或 `fullclean`）让 CMake 重新扫描。asset id 不变，Bridge 无需任何改动。

[OpenAI Pets 官方文档](https://learn.chatgpt.com/docs/pets)说明宠物是可选表现层，状态包括 Running、Needs input、Ready、Blocked；官方目前未说明外部硬件同步 API。因此近期只做语义兼容和自有资源包，未来如果出现公开 API 再增加 Adapter。

## 6. 电源状态

| 电源档位 | 典型状态 | 无线/屏幕/传感器策略 |
|----------|----------|----------------------|
| Active Voice | 按住说话/上传/预览 | 麦克风和必要音频开启，优先高带宽链路 |
| Interactive | 用户正在查看/切换 | 屏幕亮、触摸/按键活跃、事件实时 |
| Ambient | 桌面或短时待机 | 降亮度/低帧率、BLE Presence、按需 Wi-Fi |
| Notification Standby | 熄屏等待事件 | 事件驱动、BLE 优先、IMU/RTC 低功耗唤醒 |
| Deep Sleep | 长期离线/夜间 | RTC/按键唤醒，周期重连使用退避 |

Ambient 可显示低亮时钟、下一条 Attention 和两个 Provider 点。抬腕/按键恢复 Interactive；设备通过 BLE Battery Service 向 Host 暴露电量。

## 7. 续航策略

- 禁止持续麦克风监听，默认 PTT；端侧唤醒词只能作为后续可选模式并单独量测。
- 避免高频轮询；Bridge 发送事件，设备批量 ACK。
- Wi-Fi/BLE 共存策略按场景切换，避免为“备用连接”永久保持高功耗状态。
- AMOLED 默认快速熄屏；环境模式限制亮度和帧率，静态元素像素漂移，宠物动画遵守帧预算。
- 断线重连使用指数退避和随机抖动；不因 Bridge 关机整夜高频扫描。
- 语音缓存设硬上限，上传后安全释放；低电量时提示并限制高功耗动画/扬声器。
- Provider 用量按来源限频；状态使用事件推送，Budget 使用分钟级缓存，不共享同一刷新周期。
- 附件、桌面底座和外部灯通过能力发现启用并有独立功率上限；断开不影响核心 App。

## 8. 功耗量测计划

首轮先验证以下工程门槛，而不是把它们写成已达成续航：

| 使用模型 | 初始门槛 |
|----------|----------|
| Workday Mixed | 10 小时；45 分钟交互亮屏、30×20 秒 PTT、30 条通知、BLE 常规连接、按需 Wi-Fi；平均 ≤36 mA |
| Notification Standby | 熄屏、BLE 通知、每小时 2 条事件；24 小时，平均 ≤15 mA |
| Deep Sleep | RTC/按键唤醒、不维持在线；72 小时，平均 ≤5 mA |

450 mAh 按 20% 余量折算为 360 mAh，因此三档平均电流是可追溯的首轮预算。随后建立以下可复测数据：

- 各电源档位平均/峰值电流与驻留比例；
- BLE/Wi-Fi 单独、共存、扫描和重连的电流；
- 30 秒录音、编码、Wi-Fi 上传和 BLE 上传耗电；
- AMOLED 各亮度/帧率、振动和扬声器事件耗电；
- 每小时 0/2/10 次通知的 24 小时模型；
- macOS/Windows 睡眠唤醒后的重连时间和额外耗电。

量测后定义至少三个用户档位：续航优先、平衡、实时优先，并在设备显示基于实际使用模型的估计值。

## 9. 参考项目

- [Agent Island：你的回合队列与跨平台通知](https://github.com/tristan666666/agent-island)
- [CC Island：双 Provider Budget 与阈值提醒](https://github.com/alexjc-tech/cc-island)
- [CodexIsland：数据新鲜度与低功耗刷新](https://github.com/ericjypark/codex-island)
- [Meme：双 Provider 圆屏信息架构](https://github.com/EthanM2025/meme)
