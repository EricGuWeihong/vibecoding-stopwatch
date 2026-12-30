# 语音、ASR、词典与指令整理

更新日期：2026-08-13

## 1. 产品目标

语音输出不是“识别到什么就发送什么”，而是把口语安全地转换成可审阅、可追溯、路由明确的编码指令。原始转写永远可见，整理器没有静默改变意图或自动发送的权力。

## 2. 流水线

```mermaid
flowchart LR
    A["录音 / VAD / 降噪 / 音质检查"] --> B["ASR Adapter"]
    B --> C["词典与标识符归一"]
    C --> D["最小上下文注入"]
    D --> E["Prompt Refiner"]
    E --> F["原文与整理结果审阅"]
    F --> G["Provider + Session 路由"]
    G --> H["发送结果与审计"]
```

设备显示的状态机：

```text
recording → uploading → transcribing → normalizing
→ refining → review → submitting → sent / uncertain
```

任一步均可取消；断线后不得把未确认草稿自动发送。

默认使用一次性 PTT。免手持/连续对话必须显式启用、有持续录音指示、会话时限和一键退出，并在功耗/隐私设置中单独说明。

## 3. ASR Adapter 契约

每个 Adapter 声明：

- 本地/云端、支持语言、流式/批处理；
- 词级时间戳、置信度、热词/Prompt、说话人和标点能力；
- 音频格式、最大时长、隐私与数据保留属性；
- 超时、限流、成本与离线能力。
- 认证健康、区域、隐私档位、自动回退资格和支持的热词格式。

统一输出包含：

```json
{
  "transcript": "...",
  "segments": [],
  "language": "zh-CN",
  "confidence": 0.0,
  "provider": "configured-asr",
  "audioHash": "...",
  "warnings": []
}
```

凭据仅存 Bridge；设备只保存非敏感配置摘要。

Bridge 提供 ASR Health 页面和受控回退策略。例如，本地 ASR 失败时只有在用户允许“云端回退”且目标服务满足当前隐私/成本档位时才切换，否则保留音频草稿并请求选择。

### 3.1 已实现的 Watch PCM 会话边界

桌面端已实现传输无关的 `VoicePcmSessionReceiver`，作为 Wi-Fi/BLE 共用的数据面入口：

- `PCM S16LE / 16 kHz / mono`，最大 60 秒、最短 250 ms；
- Watch 使用 8,192 bytes 分片，ACK credit window 为 16,384 bytes；
- `voice.start` 在首个音频字节前冻结 `host/provider/session/leaseEpoch`；输入前 Bridge 会重新核验同一目标仍在线且 lease 未变化；
- 分片使用从 0 开始的严格 sequence；只允许最近一个相同内容分片幂等重试，乱序或同序不同内容立即终止；
- `voice.finish` 必须同时匹配分片总数、字节总数和完整音频 SHA-256；
- 空闲 5 秒或会话 75 秒超时，用户取消、断线和采集错误都显式 abort；
- Sink 在开始、持久化分片或完成阶段失败时不得 ACK 未保存数据，也不得进入 ASR。

StopWatch 已接入官方 ES8311/I²S 采集链，在设备端以有界缓冲生成 16 kHz 单声道 PCM；`Audio.FFT` 与上传使用同一采集源。Wi-Fi 上传使用独立 TLS 连接、HMAC Envelope、严格 sequence、credit 和完整音频 SHA-256。Bridge 已接入百炼实时 ASR、词典约束和指令整理，完成后返回原文及整理稿供设备审阅。

审阅和输入采用两阶段提交：`voice.finish` 只产生可审阅稿；用户按 Send 后，Watch 只提交 Voice Session ID 与已冻结目标，不回传可替换的文本。Bridge 使用该 Session 内保存的整理稿。任何歧义失败都显示为 `uncertain`，不得自动重发。

投递目标有两类：

- **Codex 会话**：通过 App Server 的 `thread/resume` + `turn/start` 输入，取得 turn id 后才算成功。会话定向受 lease 与所有权模型约束，不受系统焦点影响。
- **活跃窗口**：通过签名的平台 helper 投递到焦点窗口。转写稿经 stdin 传入，绝不出现在 argv 或进程列表中。

活跃窗口投递采用剪贴板粘贴而非逐字符合成按键：转写稿含中文，`CGEventKeyboardSetUnicodeString` 跨应用对 CJK 不可靠，而粘贴是原子的。原剪贴板按「每个 item 的每种表示形式」快照并在投递后恢复，避免把用户复制的图片降级为空。恢复延时必须长于目标应用读取剪贴板的时间——恢复过早会导致粘出**上一次的剪贴板内容**而非转写稿。

投递后经无障碍接口回读焦点控件校验，结果为三态：已确认 / 确未落地 / 无法确认（应用不暴露文本，Electron 常见）。**无法确认不得当作失败**。回读只产出布尔值，绝不输出控件内容。

Claude 不做会话级注入，原因与边界见[决策记录](../product/decision-log.md)。

百炼配置默认持久化在用户配置目录的 `voice.json`，API Key 单独存放且不写入项目。macOS 配置与密钥文件要求仅当前用户可读写；Windows 使用 `%LOCALAPPDATA%`，不要求管理员权限。`bridge:voice-config` 可在两台电脑分别完成一次配置，后续 Bridge 重启自动加载。

### 3.2 百炼电脑端配置

实时语音使用百炼北京地域的工作空间专属 WebSocket：
`wss://{WorkspaceId}.cn-beijing.maas.aliyuncs.com/api-ws/v1/inference`。Bridge 在握手阶段通过 `Authorization: Bearer ...` 鉴权，并发送 `X-DashScope-WorkSpace`；密钥不会进入 `run-task`、Watch 消息、Snapshot 或日志。16 kHz/16-bit/mono PCM 按官方 `run-task → task-started → binary audio → finish-task → task-finished` 顺序发送。

推荐的交互配置命令是：

```bash
npm run bridge:voice-config
```

零参数向导只在本机终端读取 Workspace ID 和隐藏的 API Key，默认使用 `cn-beijing`、`fun-asr-realtime` 和 `qwen-plus`。它生成版本 2 的 `voice.json`，但把 Key 放在独立的当前用户私密文件中。默认位置：

- macOS：`~/Library/Application Support/VibeCoding/voice.json` 与 `bailian-api-key`；
- Windows 11：`%LOCALAPPDATA%\VibeCoding\voice.json` 与 `bailian-api-key`，不需要管理员权限。

也可让 `voice.json` 只声明 `"apiKeySource": "environment"`，并从启动 Bridge 的进程环境读取 `DASHSCOPE_API_KEY`：

```bash
npm run bridge:voice-config -- --workspace-id WORKSPACE_ID --region cn-beijing --model qwen-plus --api-key-env DASHSCOPE_API_KEY
```

如果使用既有文件，则通过 `--api-key-file PATH` 引用；macOS/Linux 上该文件必须仅当前用户可读。两种 Key 来源互斥，配置解析也禁止额外字段。环境变量模式要求完整的一套 Voice 环境显式启用，避免把残缺环境变量与文件配置意外混用：

```text
VIBECODING_VOICE_ENABLE=true
DASHSCOPE_WORKSPACE_ID=...
DASHSCOPE_REGION=cn-beijing
DASHSCOPE_API_KEY=...
VIBECODING_REFINER_MODEL=qwen-plus
```

配置完成后先执行只显示健康状态、不显示 Workspace、Key、转写或提示文本的验证：

```bash
npm run bridge:doctor
npm run bridge:voice-smoke -- --audio /path/to/16khz-mono-pcm.wav
```

`bridge:voice-smoke` 会在本地先拒绝静音、格式不明、过短或超过 10 秒的输入，再实际验证安全 WebSocket 握手、有效 PCM ASR 生命周期和一次整理模型 JSON 调用；全部成功才输出 `VOICE_CLOUD READY`。官方依据：[实时语音识别 WebSocket](https://help.aliyun.com/zh/model-studio/websocket-for-paraformer-real-time-service)、[API Key 配置](https://help.aliyun.com/zh/model-studio/get-api-key)、[地域与 Base URL](https://help.aliyun.com/zh/model-studio/base-url)。

## 4. 词典设计

三级覆盖顺序：项目 > Provider > 全局。

词条至少支持：

```yaml
spoken_forms: ["赛普拉斯", "C press"]
canonical: "Cypress"
kind: library
case_sensitive: true
scope: project
never_rewrite: false
notes: "E2E test framework"
```

词典类型包括：仓库/分支/路径、类和函数、命令、依赖、团队名、缩写、禁替换词。项目词典可以从用户确认过的项目元数据建议生成，但不能未经确认上传源码或自动把秘密加入云端热词。

### 当前实现与仓库内词典

运行时词典是 `bridge/config/voice-dictionary.json`，随仓库分发，因此换机后内容一致。
格式为 `DictionaryRule[]`，每条必须**恰好**三个字段（多一个或少一个都会被
`voice-runtime.ts` 拒绝），至多 200 条、文件不超过 64 KB：

```json
{ "heard": "code x", "canonical": "Codex", "protected": true }
```

- `heard` 是**已经识别错的原文**，按数组顺序 `replaceAll` 逐条替换，无词边界。
  因此新增词条时必须确保 `heard` 不是任何 `canonical` 的子串，否则该条会重写
  自己的输出（例如 `深度 → 深度求索` 会得到 `深度求索求索`）。
- `protected: true` 表示整理器不得改动或删除该词：`createVoiceReviewBundle()`
  在整理后检查它是否仍然存在，不存在则整条失败并报 `refiner_failed`。专有名词、
  产品名、命令名应当设为 true。

每台机器需各自把它接进本机 `voice.json`（该字段是绝对路径）：

```bash
node bridge/src/asr/voice-config-cli.ts \
  --workspace-id <ID> --region cn-beijing --model qwen-flash --language zh \
  --api-key-file <本机私密文件> \
  --dictionary "$PWD/bridge/config/voice-dictionary.json"
```

CLI 是整体重写而非局部更新，因此其余参数必须一并给出。词典内容在 Bridge 启动时
读入环境变量，**改完需重启 Bridge**。

词典只能修正“已经见过的错法”。要让 ASR 一开始就听对，需要另一条路径：百炼侧的
热词表，通过 `--vocabulary-id` 引用（当前未配置）。

## 5. 整理模式

| 模式 | 作用 | 推荐场景 |
|------|------|----------|
| Raw | 仅词典和明显标点修正 | 精确口述代码、命令或短句 |
| Clean | 去口头重复，分句，保留原意 | 默认日常追问 |
| Structured | 整理为目标/上下文/约束/验收/问题 | 长任务或新任务 |

Structured 输出建议：

```yaml
goal: "用户要求的结果"
context: ["已知背景"]
constraints: ["明确限制"]
acceptance_criteria: ["可验证结果"]
open_questions: ["确实缺失且会影响执行的信息"]
```

整理器规则：

- 不新增用户未表达的需求、文件名、技术选型或成功标准；
- 路径、数字、版本、命令、代码符号和否定词视为高敏感 Token；
- 原文与整理稿保存关联和差异；
- 低置信度内容用占位/高亮要求确认，不“合理猜测”；
- 切换 Provider 不改变草稿归属，用户必须再次确认目标。

Bridge 在整理前提取 Protected Token：路径、分支、数字、版本、命令、代码标识符、否定词和破坏性动词，并记录其原始时间/文本跨度。整理后进行确定性校验；任何丢失、新增事实、否定极性变化或不被词典规则解释的替换都会升级风险，不能静默发送。

## 6. Watch 审阅分级

| 等级 | 条件 | 行为 |
|------|------|------|
| A | 完整文本不超过 2 个实际布局页，无未决低置信度或高风险冲突 | Watch 展示全文、目标和差异后可发送 |
| B | 3–8 页、Structured 模式或存在重要改写 | 可逐页切换 Raw/Clean 并看差异，默认建议电脑复核 |
| C | 路由不明、Protected Token 不一致、破坏性意图、语义冲突或更长 | Watch 禁止发送，电脑复核或重录 |

页数由 466×466 实际字体和布局计算，不以固定字符数代替可读性测试。切换 Host、Provider 或 Session 后，原确认失效。

## 7. 采集质量与发送语义

- 拒绝低于可配置最短时长的误触录音，并用 RMS/VAD 识别纯静音。
- 检测音频截断、Buffer Overflow、丢包和时钟异常；不完整音频不能静默进入整理器。
- 可在 ESP32-S3 上验证 ESP-SR VAD/NS，只在音质收益高于功耗/内存成本时启用。
- 用户确认后进入短暂发送缓冲；缓冲内为 `Recall`，Provider 接收后只能 `Interrupt`。
- 未确认草稿和已确认 Outbox 分开保存；设备必须区分 Queued 与 Accepted。

## 8. TTS 与语音回复

TTS 是可选输出 Adapter，用于短状态摘要、错误提示和未来宠物语音：

- 默认限制回复长度并允许仅耳机/设备扬声器/静音；
- 录音时禁止 TTS 抢占麦克风，除非完成 AEC 全双工验证；
- TTS Provider、声音、速度、音量、云端数据策略和缓存独立配置；
- 长回复只显示摘要并提示在电脑打开，不在设备连续朗读。

## 9. 上下文与隐私

允许传给整理器的上下文采用最小化策略：当前 Provider、会话标题、项目名、用户选定的最近摘要、词典。默认不发送完整源码、环境变量、密钥或整段会话历史。

配置应分别控制：原始音频、原始转写、整理稿、词典、审计日志的存储位置和保留期。云 ASR/整理器必须在 UI 显示数据将发送到哪个服务。

## 10. 验收指标

- 项目词典命中率和误替换率；
- 路径/数字/代码标识符保真率；
- 原意改变率（人工评估必须接近零）；
- 录音结束到预览的 P50/P95；
- BLE/Wi-Fi 下上传成功率；
- 用户编辑率、重录率和误路由次数；
- 云/本地模式的耗时、成本、隐私与电量差异。
- 静音误触拒绝率、音频截断检出率、ASR 回退原因可解释率；
- Recall 成功率、Accepted 后误显示为“已撤回”的次数（必须为零）。
- M0 至少 300 条、M2 发布前至少 1,000 条基准语音，覆盖中英混说、词典、路径/标识符、数字/版本、否定和破坏性指令。
- 发布样本中语义反转、Protected Token 静默损坏和误路由必须为零；不确定项必须被识别并阻断。

## 11. 参考项目

- [Baize Watch：多 ASR/TTS、音质门限与诊断](https://github.com/Zanetach/baize-watch)
- [Voice Coding Badge：语音手势与低功耗交互](https://github.com/Jiaranbb/voice-coding-badge)
- [ESP-SR：ESP32-S3 AFE/VAD/NS](https://github.com/espressif/esp-sr)
