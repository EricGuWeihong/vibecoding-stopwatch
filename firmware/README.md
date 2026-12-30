# StopWatch firmware workspace

## Directories

- `vendor/m5stopwatch-user-demo/` (local only, ignored by Git): optional pristine snapshot of the official M5Stack repository for diffing. Do not edit.
- `vibecoding-stopwatch/`: buildable working copy. Original applications stay unchanged; VibeCoding is added as one more App.

## Official baseline

- Source: <https://github.com/m5stack/M5StopWatch-UserDemo>
- Snapshot branch: `main`
- Retrieved: 2026-08-10
- Required toolchain: ESP-IDF v5.5.4

## Fetching locked dependencies

Git dependencies are pinned to immutable commits in `vibecoding-stopwatch/repos.json`; ESP Component Registry dependencies are pinned in `vibecoding-stopwatch/main/idf_component.yml` and `vibecoding-stopwatch/dependencies.lock` (committed). Fetch with either script from `vibecoding-stopwatch/`:

- `python fetch_repos.py` clones each repository and checks out the pinned commit (Git verifies the commit hash).
- `python fetch_repos_archives.py` downloads GitHub archives by commit and rejects any archive whose content does not hash to the pinned Git tree.

Neither script disables TLS checks. On Windows hosts that cannot reach the certificate revocation service, `fetch_repos_archives.py` honours `VIBECODING_CURL_SSL_NO_REVOKE=1` as an explicit, opt-in workaround; it is off by default.

## Writing a watch: backup, review, flash

Do **not** use `idf.py flash` for day-to-day writes. It rewrites the bootloader, partition table and OTA data, and it keeps no backup. Use the guarded tools from the repository root instead; they only ever write the reviewed App image at `0x20000`:

1. `pnpm firmware:backup --port <COMn | /dev/cu.usbmodemXXXX>` reads the full 16 MiB flash (read-only) into a private, per-user directory and prints `TARGET <mac>`.
2. `pnpm firmware:review` runs the tests and builds the standard firmware (the BLE transport is always linked), and writes a content-addressed candidate plus a two-hour manifest. There is one flow; the former separate BLE image and its tools are gone.
3. `pnpm firmware:flash` with no arguments is a dry run. To write, pass `--execute --port <port> --expected-mac <TARGET from step 1> --confirm-sha256 <full SHA from step 2>`.

No device MAC is built into the tools. A write only happens when the `--expected-mac` you type, the MAC recorded in a backup that is less than 24 hours old, and the MAC the connected chip reports all agree. By default the newest backup in the private directory is used; `--backup-manifest <absolute path>` selects another one (including backups that older versions wrote under `firmware/backups/`). Details: [`docs/development/firmware-safety-gates.md`](../docs/development/firmware-safety-gates.md).

### Where backups live

| OS | Default directory |
|---|---|
| Windows | `%LOCALAPPDATA%\VibeCoding\flash-backups\` |
| macOS | `~/Library/Application Support/VibeCoding/flash-backups/` |
| Linux | `~/.local/share/vibecoding/flash-backups/` (or `$XDG_DATA_HOME/vibecoding/flash-backups/`) |

`--backup-dir <absolute path>` overrides it. **A backup contains the plaintext NVS partition: pairing keys, the Bridge authentication key and Wi-Fi passwords. Never share, upload or commit backups.** To restore a backup to the same watch: `python -m esptool --chip esp32s3 --port <port> write_flash 0x0 <backup>/watch-full-16mb.bin`.

### First flash on a watch that has never run this project

The guarded tools assume the partition layout in `vibecoding-stopwatch/partitions.csv` (`ota_0` at `0x20000`, `0x4f0000` bytes). Before the first write:

1. Take a full backup (step 1 above) and keep it. This is your only way back to the factory image; also keep the official M5Burner recovery instructions at hand.
2. Compare the watch's partition table with this project's: extract the table from the backup (`0x8000`, 3 KiB) and decode it with ESP-IDF, for example
   `python -c "d=open('watch-full-16mb.bin','rb').read();open('pt.bin','wb').write(d[0x8000:0x8c00])"` and then
   `python $IDF_PATH/components/partition_table/gen_esp32part.py pt.bin`.
3. If the table matches `partitions.csv`, use the normal review → flash flow; only the App at `0x20000` is written. If the factory firmware had booted from `ota_1`, the old App may still start afterwards; in that case erase only the OTA selector (`python -m esptool --chip esp32s3 --port <port> erase_region 0xd000 0x2000`) so the bootloader falls back to `ota_0`.
4. If the table differs, a one-time full write is unavoidable: build, then run `idf.py -p <port> flash` **once**, from a clean build, after the backup in step 1. This rewrites the bootloader and partition table and loses the data in partitions that move. Every later update must go through the guarded flow.

## Optional hardened build (NVS encryption)

`vibecoding-stopwatch/sdkconfig.secure` enables HMAC-protected NVS encryption on top of the default configuration. Enabling it burns an eFuse key on first boot (irreversible) and requires pairing again. Read the header of that file before using it.
