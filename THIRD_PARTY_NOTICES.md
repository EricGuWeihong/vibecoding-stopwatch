# Third-Party Notices

本项目自有代码按根目录 [LICENSE](LICENSE)（MIT）发布；角色素材见 [LICENSE-ASSETS.md](LICENSE-ASSETS.md)。
本文件列出仓库中包含的、或构建时会下载的第三方组件及其许可证。许可证信息核对于 2026-12；
版本以各清单文件为准，升级依赖后请重新核对。标注「见上游仓库」的条目未能在本地取得许可证文本。

## 1. 仓库内包含的第三方代码

### M5Stack StopWatch UserDemo（固件基线）

- 来源：<https://github.com/m5stack/M5StopWatch-UserDemo>
- 许可证：MIT，`Copyright (c) 2026 M5Stack Technology CO LTD`
- 位置：`firmware/vibecoding-stopwatch/` 以官方 UserDemo 为基线，原许可证保留在
  [firmware/vibecoding-stopwatch/LICENSE](firmware/vibecoding-stopwatch/LICENSE)；
  来自上游的源文件保留各自的 `SPDX-FileCopyrightText: 2026 M5Stack Technology CO LTD` 版权头。
  上游自带的图标、表盘图片和音效（`main/assets/images/` 中除宠物与 `icon_vibe_coding.c` 外的文件、
  `main/assets/sfx/boot_sfx.bin`）随上游 MIT 许可证分发。

### 字体（转换为 LVGL C 数组）

以下字体均以 SIL Open Font License 1.1 授权，全文见 [LICENSES/OFL-1.1.txt](LICENSES/OFL-1.1.txt)
（亦见 <https://openfontlicense.org/open-font-license-official-text/>）。
固件只包含用 `lv_font_conv` 生成的位图子集，不包含原始字体文件（模拟器的一份例外见本节末尾）。版权行以各上游字体发布包为准。

| 生成文件 | 字体 | 版权方 | 上游 |
|---|---|---|---|
| `main/assets/fonts/MontserratSemiBold26.c` | Montserrat SemiBold | Copyright 2011 The Montserrat Project Authors | <https://github.com/JulietaUla/Montserrat> |
| `main/assets/fonts/CommissionerMedium64.c`、`CommissionerMedium108.c` | Commissioner Medium | Copyright 2019 The Commissioner Project Authors | <https://github.com/kosbarts/Commissioner> |
| `main/assets/fonts/lv_font_maple_mono_medium_24/28/48.c` | Maple Mono Medium | Copyright 2022 The Maple Mono Project Authors | <https://github.com/subframe7536/maple-font> |
| `main/assets/fonts/vibecoding_cjk_22.c` | Source Han Sans SC Normal（思源黑体） | Copyright 2014-2021 Adobe，Reserved Font Name 'Source' | <https://github.com/adobe-fonts/source-han-sans> |

`vibecoding_cjk_22.c` 是本项目从思源黑体生成的常用汉字子集；按 OFL，该衍生字体数据同样以 OFL 1.1 分发，
且不得以 “Source” 作为其字体名称。

模拟器另外包含一份**原始字体文件**，用来按固件的 Montserrat 字形绘制界面，同样以 OFL 1.1 分发，
许可证文本随文件放在同一目录：

| 文件 | 字体 | 版权方 | 上游 |
|---|---|---|---|
| `simulator/src/assets/fonts/Montserrat-Medium.ttf`（许可证 `Montserrat-OFL.txt`） | Montserrat Medium | Copyright 2011 The Montserrat Project Authors | <https://github.com/JulietaUla/Montserrat> |
生成时使用 LVGL 随附的 `scripts/built_in_font/SourceHanSansSC-Normal.otf`，其许可证文件
（`scripts/built_in_font/font_license/SourceHanSansSC/LICENSE.txt`）中的版权声明原文为：

> Copyright 2014-2021 Adobe (http://www.adobe.com/), with Reserved Font
> Name 'Source'. Source is a trademark of Adobe in the United States
> and/or other countries.

## 2. 固件构建时下载的组件（不在仓库中）

由 `firmware/vibecoding-stopwatch/fetch_repos.py` 按 [repos.json](firmware/vibecoding-stopwatch/repos.json)
拉取到 `components/`（已被 Git 忽略）；带 `patch` 的组件会应用 `patches/` 下的本地补丁（补丁随所修改组件的许可证）。

| 组件 | 版本 | 许可证 | 上游 |
|---|---|---|---|
| mooncake | v2.3.3 | MIT，Copyright (c) 2023 Forairaaaaa | <https://github.com/Forairaaaaa/mooncake> |
| mooncake_log | v1.5.0 | MIT，Copyright (c) 2024 海底撩 | <https://github.com/Forairaaaaa/mooncake_log> |
| smooth_ui_toolkit | v2.12.1 | MIT，Copyright (c) 2023 Forairaaaaa | <https://github.com/Forairaaaaa/smooth_ui_toolkit> |
| M5GFX | 0.2.19（+ `patches/M5GFX.patch`） | MIT，Copyright (c) 2021 M5Stack | <https://github.com/m5stack/M5GFX> |
| ArduinoJson | v7.4.3 | MIT，Copyright © Benoit Blanchon | <https://github.com/bblanchon/ArduinoJson> |
| LVGL | v9.5.0 | MIT，Copyright (c) LVGL Kft | <https://github.com/lvgl/lvgl> |
| M5IOE1 | 1.0.8（+ `patches/M5IOE1.patch`） | MIT，Copyright (c) 2026 M5Stack Technology CO LTD | <https://github.com/m5stack/M5IOE1> |
| M5PM1 | 1.0.6（+ `patches/M5PM1.patch`） | MIT，Copyright (c) 2025 M5Stack Technology CO LTD | <https://github.com/m5stack/M5PM1> |
| BMI270_BMM150_Sensor | 0.1.2（含子模块） | MIT，Copyright (c) 2026 lbuque；子模块许可证见上游仓库 | <https://github.com/lbuque/BMI270_BMM150_Sensor> |

由 ESP-IDF Component Manager 按 [main/idf_component.yml](firmware/vibecoding-stopwatch/main/idf_component.yml)
下载到 `managed_components/`（已被 Git 忽略）：

| 组件 | 版本约束 | 许可证 | 上游 |
|---|---|---|---|
| espressif/esp_codec_dev | ^1.5.4 | Apache-2.0 | <https://components.espressif.com/components/espressif/esp_codec_dev> |
| espressif/i2c_bus | ^1.5.0 | Apache-2.0 | <https://components.espressif.com/components/espressif/i2c_bus> |
| espressif/esp-dsp | ^1.8.0 | Apache-2.0 | <https://github.com/espressif/esp-dsp> |
| 78/esp-wifi-connect | 3.1.3（+ `patches/esp-wifi-connect-deinitialize.patch`） | MIT（组件清单声明；仓库未附许可证文本，见上游仓库） | <https://github.com/78/esp-wifi-connect> |
| 78/esp-opus-encoder | 2.4.1 | MIT（组件清单声明；仓库未附许可证文本，见上游仓库） | <https://github.com/78/esp-opus-encoder> |
| 78/esp-opus（esp-opus-encoder 的传递依赖） | 本地解析为 1.0.5 | 组件清单声明 MIT；其中的 Opus 编解码器源码为 BSD-3-Clause（Copyright 2001-2023 Xiph.Org 等，见其 `COPYING`） | <https://github.com/78/esp-opus> |
| espressif/cmake_utilities（传递依赖） | 由组件管理器解析 | Apache-2.0 | <https://components.espressif.com/components/espressif/cmake_utilities> |

构建工具链 ESP-IDF v5.5.4 为 Apache-2.0（<https://github.com/espressif/esp-idf>），不随仓库分发。

## 3. npm 依赖（直接依赖）

许可证读取自本地安装的各包 `package.json` 的 `license` 字段（Simulator 读取自 `package-lock.json`）。

### 根目录（Bridge）

| 包 | 版本 | 许可证 |
|---|---|---|
| multicast-dns | 7.2.5 | MIT |
| serialport | 13.0.0 | MIT |
| ws | 8.18.3 | MIT |

### simulator/

| 包 | 版本 | 许可证 |
|---|---|---|
| react | 19.2.0 | MIT |
| react-dom | 19.2.0 | MIT |
| vite | 6.4.2 | MIT |
| @vitejs/plugin-react | 5.0.4 | MIT |

### integrations/dsh-companion/

运行时依赖：

| 包 | 版本 | 许可证 |
|---|---|---|
| ws | 8.18.3 | MIT |

宿主提供的 peer 依赖与开发依赖（不打包进发布物）。peer 范围取自 `package.json` 的 `peerDependencies`
（除 `@deepseek-ai/cordis` 外均为 optional）；「开发依赖」列是本地为类型检查和测试安装的版本：

| 包 | peer 范围 | 开发依赖（本地版本） | 许可证 |
|---|---|---|---|
| @deepseek-ai/cordis | ^4.1.0 | ^4.1.0（4.1.0） | MIT |
| @deepseek-ai/dsh-api-session-controller | >=0.4.0-rc.1 <0.5.0-0 | 0.2.2-rc.5 | MIT |
| @deepseek-ai/dsh-api-workspace-controller | >=0.4.0-rc.1 <0.5.0-0 | 0.2.2-rc.5 | MIT |
| @deepseek-ai/dsh-client-ui-approval | >=0.4.0-rc.1 <0.5.0-0 | — | 未在本地安装，见上游（DeepSeek Harness 发行包） |
| @deepseek-ai/dsh-client-ui-conversation | >=0.4.0-rc.1 <0.5.0-0 | 0.2.2-rc.5 | MIT |
| @deepseek-ai/dsh-client-ui-session | >=0.4.0-rc.1 <0.5.0-0 | 0.2.2-rc.5 | MIT |
| @deepseek-ai/dsh-client-ui-session-status | >=0.4.0-rc.1 <0.5.0-0 | — | 未在本地安装，见上游（DeepSeek Harness 发行包） |
| @deepseek-ai/dsh-client-ui-workspace | >=0.4.0-rc.1 <0.5.0-0 | 0.2.2-rc.5 | MIT |
| @deepseek-ai/dsh-client-store | — | 0.2.2-rc.5 | MIT |
| @deepseek-ai/dsh-client-ui-slots | — | 0.2.2-rc.5 | MIT |
| @deepseek-ai/dsh-session | — | 0.2.2-rc.5 | MIT |
| @types/node | — | ^26.2.0（26.6.3） | MIT |
| @types/semver | — | 7.7.0 | MIT |
| @types/ws | — | 8.18.1 | MIT |
| semver | — | 7.7.0 | ISC |
| typescript | — | ^5.9.3（5.9.3） | Apache-2.0 |
| vitest | — | ^4.1.10（4.1.11） | MIT |

传递依赖的许可证可用 `pnpm licenses list` 查看。
