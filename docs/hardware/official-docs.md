# M5Stack StopWatch C152 官方资料索引

更新日期：2026-08-09

## 产品概览

StopWatch C152 是基于 ESP32-S3R8 的圆形 AMOLED 触控开发板，面向便携交互设备、电子徽章和轻量 IoT 终端。

核心资源：

- [官方产品页](https://shop.m5stack.com/products/m5stack-stopwatch-dev-kit-esp32-s3)
- [官方发布公告](https://shop.m5stack.com/blogs/news/m5stack-releases-stopwatch-an-expressive-amoled-interface-for-interactive-projects)
- [官方产品与开发文档](https://docs.m5stack.com/en/core/StopWatch)
- [中文 PDF 版产品文档](https://m5stack.oss-cn-shenzhen.aliyuncs.com/resource/docs/static/pdf/static/zh_CN/core/StopWatch.pdf)

## 硬件规格摘要

| 项目 | 参数 |
|------|------|
| 主控 | ESP32-S3R8，双核 Xtensa LX7，最高 240 MHz |
| 存储 | 16 MB Flash、8 MB PSRAM |
| 显示 | 1.75 英寸圆形 AMOLED，466×466，CO5300，QSPI |
| 触控 | CST820B |
| 输入 | 2 个可编程按键、1 个电源键、触摸屏 |
| 音频 | ES8311、MEMS 麦克风、AW8737A、8Ω 1W 扬声器 |
| 反馈 | 振动马达 |
| 传感器 | BMI270 六轴 IMU |
| RTC | RX8130CE |
| 无线 | 2.4 GHz Wi-Fi；ESP32-S3 同时具备 BLE 能力 |
| 扩展 | HY2.0-4P、背部 2.54-7P 与 2.54-6P |
| 电源 | M5PM1 多级电源管理、450 mAh 电池、USB-C 5V |
| 尺寸/重量 | 52 × 52 × 15.5 mm，39 g |

## 官方开发路径

### Arduino / PlatformIO

- [Arduino 快速开始](https://docs.m5stack.com/en/arduino/stopwatch/program)
- [Button](https://docs.m5stack.com/en/arduino/stopwatch/button)
- [Touch](https://docs.m5stack.com/en/arduino/stopwatch/touch)
- [M5PM1 与 M5IOE1 电源管理](https://docs.m5stack.com/en/arduino/stopwatch/m5pm1_m5ioe1)
- [M5Unified](https://github.com/m5stack/M5Unified)
- [M5GFX](https://github.com/m5stack/M5GFX)
- [M5PM1](https://github.com/m5stack/M5PM1)
- [M5IOE1](https://github.com/m5stack/M5IOE1)

官方产品文档还列出了 Battery、Display、IMU、MIC、RTC、Speaker、Vibration 等专项示例。

当前示例的关键版本要求：

- M5Stack Board Manager ≥ 3.3.7
- Board 选择 `M5StopWatch`
- M5Unified ≥ 0.2.15
- M5GFX ≥ 0.2.21

官方 PlatformIO 示例使用 `esp32s3box` 作为基础 board，并显式设置 16 MB Flash、OPI PSRAM 及 USB CDC 参数。项目正式实现时应锁定已验证的 PlatformIO platform 与库版本，避免上游更新破坏构建。

### ESP-IDF / 出厂固件

- [M5StopWatch-UserDemo](https://github.com/m5stack/M5StopWatch-UserDemo)
- [出厂固件使用教程](https://docs.m5stack.com/en/guide/display_device/stopwatch/usage)
- [恢复出厂固件](https://docs.m5stack.com/en/guide/restore_factory/stopwatch)

出厂固件包含电子徽章、表盘、闹钟和秒表。官方仓库适合参考外设初始化、LVGL/Mooncake 应用结构和功耗控制。

### UiFlow2

- [UiFlow2 StopWatch 快速开始](https://docs.m5stack.com/en/uiflow2/stopwatch/program)
- [UiFlow2 Web IDE](https://uiflow2.m5stack.com/)

UiFlow2 适合快速验证屏幕、按键和传感器交互；完整 Vibe Coding 工具更适合 ESP-IDF 或 PlatformIO/Arduino。

## 下载与烧录

- 开机/复位：短按电源键。
- 关机：快速双击电源键。
- 下载模式：连接 USB-C，长按电源键约 2 秒，绿灯亮后松开。
- 恢复固件：使用 M5Burner 选择 StopWatch 固件并烧录。

## 与本项目相关的硬件约束

- 450 mAh 电池不适合持续高亮、持续 Wi-Fi 和持续麦克风采集。
- AMOLED 应采用自动熄屏、降低静态高亮区域和合理刷新率，兼顾续航与烧屏风险。
- 语音数据量远高于状态事件，按住说话时再启用音频链路。
- 振动、扬声器、Wi-Fi 和屏幕均应按场景分级关闭。
- 凭据和项目文件不应放入设备 Flash。
