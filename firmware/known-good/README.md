# 已验证可用的固件

编译产物目录 (`build-*/`) 会被 clean rebuild 整个删除，所以经过真机验证的镜像复制到这里保存。
本目录的 `.bin` 不进 git（见 `.gitignore`），只有本文件进。

## ecc265bc — BLE 语音端到端打通（2026-08-19）

```
SHA256  ecc265bc5fa93c620c6d351814ec427840be04a7d3ec383da60a1bee4dcd7c7b
目标     作者的验证设备（MAC 不入库；刷写时由 --expected-mac 与整片备份绑定）
偏移     0x20000
门禁     TESTS 340 FIXTURES 15 RESERVE 648496
源码     作者开发历史中的提交（早于公开仓库，未随公开仓库发布）
```

**真机实测**（120 秒窗口，两次完整语音）：`notify failed` 0 次，`disconnected` 0 次，
`ONLINE -> RETRYING` 0 次；按键到 `voice.start` 78 ms；音频连续 25 块无中断；
转写结果回传成功。

**包含的修复**：

- 写访问回调不再要求链路层加密（这是四处加密要求里最后被发现的一处，也是唯一无日志的）
- 唤醒条件改用 `mutationInFlight()`，语音不再等满 5 秒轮询间隔
- 语音阶段全程暂停快照下载
- notify 遇 `BLE_HS_ENOMEM` 重试而非终止会话

配套的桥端修复在 `bridge/src/transport/ble-watch-server.ts`，同一 tag 内。

## 恢复方法

本目录的镜像都早于「BLE 并入标准固件」，现行刷写器（`firmware:flash`，只接受 v4 `standard-ble-runtime` 清单）
**刷不了**这些旧候选。回滚有两条路：

1. **整片备份回滚**（推荐）：用刷写前做的整片备份恢复整块 Flash（含当时的 NVS 与配对）：

   ```bash
   python -m esptool --chip esp32s3 --port <端口> write_flash 0x0 <备份目录>/watch-full-16mb.bin
   ```

2. **检出旧提交、用旧工具**：检出镜像对应的源码提交，用那个提交里的审查与刷写工具重新生成并刷写候选。
   本目录记录的镜像早于公开仓库，公开历史里没有对应提交，只能走第 1 条。

要在当前代码上回到一个已知可用状态，按现行流程重新审查和刷写：

```bash
pnpm firmware:backup --port <端口>          # 先做整片备份，记下输出的 TARGET
pnpm firmware:review                        # 生成两小时有效的审查候选，记下 SHA256
node bridge/src/firmware/flash-reviewed-firmware.ts --execute \
  --port <端口> \
  --expected-mac <备份输出的 TARGET> \
  --confirm-sha256 <审查输出的 SHA256>
```

刷机工具要求一份未过期（2 小时内）的审查清单和 24 小时内的整片备份（默认取用户私有备份目录里最新的一份，
也可用 `--backup-manifest <绝对路径>` 指定）。
