# StopWatch 466×466 UI 交互模拟器

模拟器按固件 `firmware/vibecoding-stopwatch/main/apps/app_vibe_coding/` 的界面代码在浏览器里重画 466×466 圆屏：坐标、颜色、字号和交互规则都照固件抄（固件是唯一真相，改界面先改固件再同步这里）。状态机用与 Bridge 投影层共用的 `shared/watch-ui/` reducer，固件本地才有的部分（提问向导、收件箱已读、列表翻页、审批 DETAILS 展开）在 `src/simState.js` 里补上。

## 屏幕

左侧按钮可直接切到每个屏幕（演示数据全部是虚构的）；也可以像手表一样操作：

- **Home**：三胶囊 Provider 标签（点击或左右滑动切换）、左右用量弧、宠物（点一下有反应）、未读胶囊（“2 NEW”，按最紧急的未读着色）+ 状态。
- **Tasks**（左肩键）：当前 Provider 的任务，状态点：运行中蓝、完成绿、等你橙、异常红；每页 4 行，右肩键翻页。点审批 / 提问行直接打开对应页面。
- **Notifications**（从顶边下拉）：ACTION · n / COMPLETED · n / EARLIER 分组，每页 3 行；点已完成行即标为已读。
- **Question**：全屏提问向导，`1 / 2 • 标题`、题干、补充说明、胶囊选项（REC 标记推荐项），CLOSE/BACK 与 NEXT/SUBMIT 肩键。
- **Approval**：`>_` 图标、REJECT / APPROVE 描边胶囊、意图标题、命令行、DETAILS 展开全文、ALLOW FOR SESSION 与 INTERRUPT TASK。
- **Voice**：右肩键开始录音（FFT 频谱），再按右肩键结束 → 理解中 → 已发送到桌面（Reset / Enter）。
- **Settings**（从底边上拉）。
- A / B（或键盘 A、B）是左右肩键；同时长按 A+B 返回原生主菜单。

## 运行

在本目录安装依赖后运行：

```sh
pnpm install --frozen-lockfile --ignore-workspace
pnpm dev
```

`pnpm dev` 会尝试读取本机 Bridge 的实时快照（`/api/watch-snapshot`），读到后显示真实会话；截图请用下面的脚本，它不读实时数据。

测试、生产构建与托管兼容检查：

```sh
pnpm test:ui
pnpm build
pnpm test:sites
```

根目录 Bridge/共享模型测试：

```sh
node --test bridge/test/*.test.ts
```

## README 截图

在仓库根目录运行（需要 Python 3 + `playwright` + Pillow 与本机 Microsoft Edge），会构建模拟器、用 `vite preview` 以 2× 像素密度截下每个屏幕，写到 `docs/images/readme/`（每屏一张 PNG 和两行拼图 `overview.png`）：

```sh
python simulator/scripts/capture-readme.py
```

## 代码入口

- `src/watchRenderer.js`：466×466 Canvas 渲染与触控命中，逐个对应固件的 `build*()`。
- `src/firmwareUi.js`：固件的颜色常量、状态色、收件箱分组与提问向导规则。
- `src/simState.js`：共享 reducer 之外的固件本地交互。
- `src/demoScenes.js`：虚构演示数据与各屏幕的预设。
- `src/App.jsx`：手势、实体键模拟、录音时序、宠物 GIF 解码和浏览器状态读数；`?scene=<id>&capture=1` 只显示表盘。
- `../shared/watch-ui/`：固件、Bridge 与模拟器共用的状态、Token 和 reducer。

字体：拉丁字母用 LVGL 内置字体的源字体 Montserrat Medium（`src/assets/fonts/`，OFL-1.1），中文用系统的 Noto Sans SC / 思源黑体（与手表的 Source Han Sans SC 同一设计）。宠物是固件里的同一组 GIF（`src/assets/pets/`）。

模拟器用于看界面和状态转换；它不替代真机显示、触控、麦克风、BLE 和续航验收。
