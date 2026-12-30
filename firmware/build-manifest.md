# VibeCoding firmware build manifest

Build date: 2026-08-11

## Toolchain

- ESP-IDF: v5.5.4
- esptool.py: v4.12.0
- Target: ESP32-S3
- Flash mode: DIO, 80 MHz, 16 MB

## Flash images

| Offset | Image | Size | SHA-256 |
|---:|---|---:|---|
| `0x0` | `vibecoding-stopwatch/build/bootloader/bootloader.bin` | 20,832 bytes | `f91a20543cc50e15bbad0c4d7b15761ed056e81483d14cf07d8975ba266d6ab6` |
| `0x8000` | `vibecoding-stopwatch/build/partition_table/partition-table.bin` | 3,072 bytes | `f0c8b0a90126e8c580fcdca829817d1ff23cba520da1eddebc81f753120f053e` |
| `0xd000` | `vibecoding-stopwatch/build/ota_data_initial.bin` | 8,192 bytes | `7d2c7ac4888bfd75cd5f56e8d61f69595121183afc81556c876732fd3782c62f` |
| `0x20000` | `vibecoding-stopwatch/build/StopWatch-UserDemo.bin` | 3,809,392 bytes (`0x3a2070`) | `86040c15b94663cc23625f519934835469916f92a02240d5447452005f3dbf6d` |

The application partition is `0x4f0000` bytes. The revised application leaves `0x14df90` bytes (26%) free.

## Hardware gate

The target ESP32-S3 was re-identified by its MAC (recorded only in the private backup manifest, not in this repository). Its complete 16 MB factory flash was backed up and verified before writing. ESP-IDF then flashed all four generated images at the offsets above; esptool verified the hash of each written image and completed a hard reset. This one-time full write predates the guarded backup → review → flash tools; see `README.md` for the current procedure, including first-time flashing.

Post-flash serial verification confirmed:

- ESP-IDF v5.5.4 bootloader loaded the app from `ota_0` at `0x20000`.
- 16 MB Flash and 8 MB PSRAM were detected; the PSRAM memory test passed.
- PMIC, IO expander, display, touch, audio, IMU, RTC, buttons and filesystem initialized.
- The native Launcher created all original apps and `VibeCoding`.
- Runtime observation confirmed Launcher → VibeCoding → Launcher → VibeCoding lifecycle transitions and normal PWM haptic activity during physical interaction.
- No panic, reset loop or exception appeared during the observation window.

## 2026-08-11 UI correction refresh

After first hardware inspection, the App was revised to keep shoulder and quota text inside fixed circular safe areas, align the Provider and attention badge in one row, restore drawer direction hints, and add visible/haptic pet interaction. The same ESP32-S3 MAC was re-identified before writing. Only the App image at `0x20000` was refreshed; bootloader, partition table and OTA data were not rewritten. esptool verified the written data hash and completed a hard reset. Post-write serial observation showed normal interaction PWM activity without panic or abnormal reset; final visual acceptance remains user-observed on the physical display.
