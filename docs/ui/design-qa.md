# StopWatch UI 模拟器设计 QA

日期：2026-08-11

目标：核对 466×466 可运行模拟器与第三轮最终状态稿，并验证核心交互可达。

## 视觉对照

| 状态 | 对照文件 | 结论 |
|---|---|---|
| Codex 主页 | `qa/home-comparison-v1.png` | Provider 标签、肩键粗弧、额度剩余/已消耗方向、中心宠物和底部电量一致；首轮发现的左侧额度方向已修正。 |
| 录音 Audio.FFT | `qa/voice-comparison-v1.png` | 中心圆向外径向 FFT、加粗且分离的射线、录音胶囊和动态肩键一致。 |
| ASR 复核 | `qa/asr-comparison-v1.png` | 正文直接使用圆形中段，无文本卡；滚动条、Input/Delete 与 Draft Synced 可见。 |
| 当前 Provider Task 页 | Round 6 本地预览 | 只显示当前 Provider 会话；前置红/黄/绿状态圆点，无蓝/橙 Provider 轨和重复状态文字；首行避开肩键安全区。 |
| Round 6 主页 | Round 6 本地预览 | Task/Voice 说明继续内移；Provider 名称粗体、角标数字上移；额度数字提升一级并加粗；宠物从 Pet Profile 资源注册表加载。 |

## 交互覆盖

- Codex/Claude 横向滑动：共享状态测试通过；真机 Claude Buddy 与角标基线等待用户目视确认。
- 主页左肩 Voice、右肩 Open：通过。
- 顶部任务抽屉、底部设置抽屉：通过。
- 录音 Finish → processing → ASR review、Delete/Input：通过。
- Attention 行二次确认 → Approval：通过。
- Reject、Approve、Interrupt：通过。
- Approval All：状态机与 Bridge 投影测试通过；仅当请求决策集合与 Provider 运行时能力同时允许时启用。
- 实体 A/B 模拟键：通过。
- A+B 返回原生主菜单请求：通过；截图为 `qa/simulator-native-home-v1.jpg`。
- 浏览器控制台：无 error/warning。

## 自动化与构建

- Bridge/共享模型：43/43 通过。
- Simulator Vite production build：通过。
- Sites worker/package 兼容：4/4 通过。

## 非阻塞后续项

- 独立 Claude Buddy 已生成并接入 Provider/App Pet Profile；真机资源已编译并刷新，不再复用 Codex Pet 或做色相变换。
- 真实字体栅格、AMOLED 灰阶、触控边缘、Audio.FFT 采样、A+B 长按阈值和额度弧亮度仍需在 StopWatch 真机校准。
- Claude CLI Approval All 继续按运行时能力探测；未验证时 UI 保持不可用，不做权限绕过。

Final result: 本地实现与自动化通过；Round 6 真机视觉/手势等待用户确认
