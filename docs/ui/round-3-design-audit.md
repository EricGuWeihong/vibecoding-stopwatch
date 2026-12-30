# StopWatch Vibe Coding UI 第三轮审查与修订规范

## 审查结论

第二轮 Option 3 的问题不是单一的视觉风格偏差，而是仍以矩形 Dashboard 的方式安排圆屏：两个 Provider 标题、Tasks、Voice 和任务环同时占据一级层级，中心与圆周均过载。

![第二轮 Option 3](./audit/2026-08-10-round-3/option-3-current.png)

与官方主菜单相比，原生界面把圆屏最宽的中部留给单一焦点，把时间、页点和左右操作压在圆周内侧；半透明弹层也只在需要决策时出现，不作为常驻背景。

参考对象（官方截图不随仓库分发，请到 [M5Stack 文档中心的 StopWatch 产品页](https://docs.m5stack.com/en/core/StopWatch)（<https://docs.m5stack.com/>）查看原图）：

- **官方主菜单**：中部是单一大图标焦点，时间、页点和左右箭头压在圆周内侧。
- **官方半透明弹层**：毛玻璃对话框只在需要决策时浮在内容之上，不作为常驻背景。

## 保留与删除

- 保留 Option 3 的“当前 Provider 宠物为中心焦点”。
- 删除中心任务环：它和 Tasks 入口重复，并切碎宠物周围的留白。
- 删除常驻 Tasks 与 Voice 圆形图标按钮；实体键附近只显示小弧点与当前动作文字。
- 删除分散的 Provider 页点和独立数字角标；左右滑动或点击相邻标签切换 Provider。
- 顶部合并显示 `Codex | n` 与 `Claude | n`：当前 Provider 使用品牌色圆角毛玻璃标签，非当前 Provider 使用品牌色文字并保留待处理数量；切换后标签背景随蓝/橙互换，数量仍绑定各自 Provider。
- 删除所有页面常驻的 `Hold A+B Home`，但固件继续保留同时长按 A+B 返回原生主菜单。

## 圆屏空间模型

1. 顶部 12 点方向：紧凑时间、相邻 Provider/待处理标签、下拉把手。
2. 左侧圆弧：第一额度窗口；Provider 色表示剩余可用，浅灰表示已消耗。
3. 右侧圆弧：第二额度窗口；Provider 色表示剩余可用，浅灰表示已消耗。
4. 约 10 点与 2 点方向：贴近实体 A/B 的粗弧线与动态动作文字；左肩键固定黄色，右肩键固定绿色，不使用 Provider 蓝/橙。
5. 中心宽弦区：主页为宠物与摘要；录音为 Audio.FFT；复核为整理文本；抽屉为 3–4 行列表。
6. 底部 6 点方向：紧凑电量百分比和上拉把手，共享底部弧形空间。

## 层级与手势

| 手势 | 结果 |
|---|---|
| 左右滑动 | 在 Codex 与 Claude 页面间切换 |
| 顶部下拉 | 打开任务与 Attention 列表抽屉 |
| 底部上拉 | 打开连接、语音、词典、显示与电源设置列表 |
| 点击宠物 | 轻互动；有红色 Attention 时优先进入关注项 |
| 同时长按 A+B | 无条件返回 StopWatch 原生主菜单 |

## 额度弧数据模式

| 账户模式 | 左侧弧 | 右侧弧 | 弧线语义 |
|---|---|---|---|
| 有配额订阅 | Provider 实际提供的较短额度窗口，如周额度 | Provider 实际提供的较长额度窗口，如月额度 | Provider 色＝剩余可用，浅灰＝已消耗；只显示 API 确实返回的窗口，不推测不存在的月额度 |
| 第三方 API、无硬额度 | `CTX 32K / 200K`，按 Context 容量分段 | `MONTH 12.4M` 当月累计 Token | Context 弧仍按剩余/已用分段；月累计没有上限时只显示数值和连续 Provider 色细轨，不伪造百分比 |
| 第三方 API、有自定义预算 | Context 使用/容量 | 当月累计/用户预算 | 两侧均按剩余/已消耗分段，预算来源需明确标为用户配置 |

当当前页为 Claude 时，所有额度可用段改为橙色；实体键弧线始终保持左黄、右绿。若 Provider 不提供可靠用量数据，显示 `N/A` 与数据时间戳，不推算百分比。

## 语音状态机

`idle → recording → processing → review → input | delete`

- `recording`：中央只显示 StopWatch 原生中心圆向外放射的实时 Audio.FFT、录音时长和 Provider；实体键文字为 `Cancel` / `Finish`。
- `processing`：保留低频呼吸动画和阶段文字，不伪造已经完成的转写。
- `review`：整理后的正文直接占据圆形中段，超长时显示细滚动条；实体键文字为 `Delete` / `Input`。
- 文本在 Bridge 写入桌面输入框后，StopWatch 与桌面必须显示同一个 `draft_id` 的内容，避免误投或版本错位。

## 毛玻璃约束

- AMOLED 基底保持纯黑，不铺满亮白雾化层。
- 毛玻璃只用于抽屉、短状态胶囊和审批卡：低透明烟紫/蓝灰，细亮边和轻微背景模糊。ASR 长文本不包在卡片内。
- Codex 蓝、Claude 橙只标识 Provider；绿/黄/红只标识完成、执行中、待关注。
- 时间、电量和非关键辅助文字使用低对比灰白，避免和任务状态竞争。

## 第三轮关键状态稿

### 主页：当前 Codex

![主页](./mockups/round-3/01-home-codex-v4-final.png)

- 左右额度弧使用 Provider 色显示剩余、浅灰显示已消耗；订阅模式为周/月，第三方 API 模式为 Context/月累计 Token。
- 实体键提示使用较粗弧线，左黄、右绿，不能使用 Provider 蓝/橙。
- Codex 与 Claude 相邻显示，待处理数量直接附在应用名后；当前应用用品牌色圆角玻璃标签框起，另一应用用品牌色文字提示可切换。

### 录音：Audio.FFT

![录音 Audio.FFT](./mockups/round-3/02-voice-recording-v5-final.png)

- 复用 StopWatch 原生的中心圆向外放射 FFT 柱，不使用横向 waveform 或横向频谱。
- 录音时隐藏资源弧线，把圆屏最宽水平弦留给 FFT。

### ASR 复核

![ASR 复核](./mockups/round-3/03-asr-review-v4-final.png)

- 整理正文不放入文本框，直接使用圆形中段；过长时显示右侧细滚动条。
- `Delete` 与 `Input` 靠近实体键，决策可逆且不在卡内叠加按钮。

### 顶部任务抽屉

![顶部任务抽屉](./mockups/round-3/04-top-task-drawer-v4-final.png)

- 四行是 466×466 的首屏密度上限；标题统一为 TASKS，行左侧蓝/橙轨表示 Provider，右侧红/黄/绿标志表示状态。
- 底部上拉设置抽屉复用同一列表组件，内容改为连接、语音/ASR、词典、显示/震动和电源。
