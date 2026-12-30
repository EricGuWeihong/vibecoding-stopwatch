# 已验证可用的固件

编译产物目录 (`build-*/`) 会被 clean rebuild 整个删除，所以经过真机验证的镜像复制到这里保存。
本目录的 `.bin` 不进 git（见 `.gitignore`），只有本文件进。

## ecc265bc — BLE 语音端到端打通（2026-08-19）

```
SHA256  ecc265bc5fa93c620c6d351814ec427840be04a7d3ec383da60a1bee4dcd7c7b
目标     作者的验证设备（MAC 不入库；刷写时由 --expected-mac 与整片备份绑定）
偏移     0x20000
门禁     TESTS 340 FIXTURES 15 RESERVE 648496
源码 tag firmware-ble-voice-working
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

```bash
pnpm firmware:backup --port <端口>          # 先做整片备份，记下输出的 TARGET
node bridge/src/firmware/flash-ble-hil-firmware.ts --execute \
  --port <端口> \
  --expected-mac <备份输出的 TARGET> \
  --confirm-sha256 <上面的 SHA256> \
  --experimental-ble-hil
```

刷机工具要求一份未过期的 review manifest 和 24 小时内的整片备份（默认取用户私有备份目录里最新的一份，
也可用 `--backup-manifest <绝对路径>` 指定）。若 manifest 已过期而需要直接回滚这个镜像，
先跑一次 `pnpm firmware:review-ble-hil` 重新生成，或在完成整片备份后用 esptool 直刷本目录的 `.bin` 到 `0x20000`。
