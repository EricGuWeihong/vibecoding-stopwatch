# 固件审查门禁的三档范围

`review-ble-hil-firmware.ts`（BLE 实验版）和 `review-firmware.ts`（稳定版）都接受
`--scope full|feature|change` 与 `--base <git ref>`。不带参数等于 `--scope full`，行为与以前一致。

## 三档做什么

| 档 | Node 测试 | 固件 host fixtures | 构建 |
|---|---|---|---|
| `change` | 只跑受改动影响的 | 只跑受改动影响的 | 只构建要刷的镜像 |
| `feature` | 受影响的 + 核心回归集 | 受影响的 + 核心 fixtures | 只构建要刷的镜像 |
| `full` | 全部 | 全部 | 稳定版 + BLE 探针两个都构建 |

三档都会做：managed components 校验和、要刷的那个镜像的构建、内存预算、符号、音频单入口、大小、stale 检查。
HIL 门禁"要刷的镜像"是 BLE 探针构建；稳定门禁是稳定构建。`change`/`feature` 的 BLE 内存对比沿用上一次构建出的
另一个变体，所以该变体的构建目录必须已经存在（跑过一次 `full` 即可）。

改动集合 = `git diff --name-only <base>...HEAD` + 未提交改动（`git diff HEAD`）+ 未跟踪文件。

"受影响"的判断：

- Node 测试：测试文件本身改了；或它的相对 import（含 `import()`、`export ... from`、`new URL(..., import.meta.url)`）
  传递依赖里有改动文件；或测试侧文件里出现了改动文件的路径/文件名、或 `*.ext` 通配命中改动文件的扩展名。
  import 解析不出来、或有非字面量 `import()` 的测试一律算受影响。`package.json`、`pnpm-lock.yaml` 改了算全部受影响。
- host fixture：它的源文件、强制包含的 `tests/msvc_host_compat.h`，或经 `#include` 递归到的本地头文件（按 `main/`
  和 fixture 的 include 路径解析）里有改动文件。`run-host-fixtures.ts` 改了算全部受影响。

核心回归集写在 `bridge/src/firmware/gate-scope.ts` 的 `CORE_NODE_TEST_GROUPS` 和 `CORE_HOST_FIXTURES`：
协议与快照、BLE 传输、固件安全与刷机工具、配对与设备注册。

## 护栏

- `change` 碰到高风险路径直接拒绝：`watch_bridge_envelope*`、`watch_bridge_canonical*`、`watch_bridge_state*`、
  `watch_bridge_ble*`、`watch_bridge_receiver*`、`shared/watch-ui/`、`bridge/src/protocol/`、`bridge/src/firmware/`、
  `sdkconfig*`、`partitions*`、`CMakeLists.txt`、`idf_component.yml`、`dependencies.lock`、`managed_components/`、`patches/`。
- 改动集合为空时 `change`/`feature` 拒绝，用 `full`。
- `--base` 必须能解析成提交并且是 HEAD 的祖先。
- 改了 bridge/shared 代码却一个受影响的 Node 测试都没选中时拒绝（选择逻辑不可信），用 `full`。

manifest 记录 `testScope`、`testBase`（完整 SHA，`full` 为 `null`）、`selectedTestFiles`、`selectedFixtures`；
没有这四个键的旧 manifest 会被刷机工具拒绝，重跑一次门禁即可。刷机工具在 dry-run 和执行后都会打印
`TEST_SCOPE <scope> BASE <sha|->`。

## 什么时候用哪档

- `change`：单点修复，不碰上面的高风险路径。比如改一个界面文案、修一个 bridge 里的小 bug。
- `feature`：新增功能，或改动碰到了高风险路径但还不到发版。
- `full`：推 `main` 前、发版前、改了协议/刷机工具/构建配置之后、`change`/`feature` 被护栏拒绝时，以及距离上次
  `full` 已经太久。

## 示例

```powershell
# BLE 实验版，只验证最近一次提交以来的单点修复
# （可选）每个 worktree 用独立的 BLE 构建目录，避免共用 CMake 缓存
$env:VIBECODING_BLE_PROBE_BUILD_DIR = 'C:\vibecoding-ble-probe'
node bridge/src/firmware/review-ble-hil-firmware.ts --scope change --base HEAD~1

# 新功能分支，以 main 为基准
node bridge/src/firmware/review-ble-hil-firmware.ts --scope feature --base main

# 完整回归（等同于不带参数）
node bridge/src/firmware/review-ble-hil-firmware.ts --scope full

# 只跑指定的 host fixtures
node bridge/src/firmware/run-host-fixtures.ts --only state-test,canonical-test
```

门禁结束时打印 `SCOPE <scope> BASE <sha|-> TESTS <n> (files <k>/<total>) FIXTURES <m>/<total>`、
选中的测试与 fixture 列表，以及各阶段耗时 `TIMING ...`。
