# StopWatch 466×466 UI 交互模拟器

这是 StopWatch Vibe Coding 首个可运行 UI 垂直切片。模拟器使用与 Bridge 投影层共用的 `shared/watch-ui/` 状态与 reducer，并按 466×466 原生圆屏坐标渲染。

## 已支持的交互

- 点击相邻 `Codex | n` / `Claude | n` 标签或左右滑动切换 Provider；数量保持绑定原 Provider。
- 左黄、右绿肩键弧与动态动作文字；画布肩区和下方 A/B 模拟实体键均可操作。
- 顶部下拉任务抽屉、底部上拉设置抽屉。
- 主页额度剩余弧、Provider 宠物/Buddy 色彩状态与正在运行数量。
- 录音 → Audio.FFT → ASR 处理 → 整理文本复核 → Input/Delete。
- 任务选择、Reject、Approve、Interrupt，以及按运行时能力启用的 Approval All。
- A+B 全局返回原生 StopWatch 主菜单请求；模拟器下方中键可直接验证此动作。

## 运行

在本目录安装依赖后运行：

```sh
pnpm install
pnpm dev
```

生产构建与托管兼容检查：

```sh
pnpm build
pnpm test:sites
```

根目录 Bridge/共享模型测试：

```sh
node --test bridge/test/*.test.ts
```

## 代码入口

- `src/watchRenderer.js`：466×466 Canvas 渲染与圆屏触控命中。
- `src/App.jsx`：手势、实体键模拟、录音/处理时序和浏览器状态读数。
- `../shared/watch-ui/`：固件、Bridge 与模拟器共用的状态、Token 和 reducer。
- `../bridge/src/ui/watch-ui-projector.ts`：Bridge Session/Approval 到 Watch UI 的投影。

模拟器用于在真机固件组件完成前验证信息架构、颜色语义和状态转换；它不替代真机显示、触控、麦克风、BLE 和续航验收。
