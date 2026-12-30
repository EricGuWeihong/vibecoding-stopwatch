# Bridge

The Bridge is the desktop half of VibeCoding StopWatch. It runs as the current
user (no administrator rights), talks to the Watch over Wi-Fi (HTTPS) or BLE,
and connects it to Codex, Claude Code / Claude Desktop and DeepSeek Harness
(DSH): task lists, approvals, desktop focus, voice dictation and usage rails.

It is written in the TypeScript subset that Node.js 24 runs directly; there is
no build step. It has three runtime dependencies (`ws`, `multicast-dns`,
`serialport`), installed with pnpm.

## Install

```bash
corepack enable          # once, so the pinned pnpm version is used
pnpm install --frozen-lockfile
```

Install scripts of dependencies are not run (`pnpm-workspace.yaml`):
`@serialport/bindings-cpp` ships prebuilt binaries for the supported platforms.

On Windows, the input helper needs Python 3 with the packages pinned in
`bridge/native/windows/requirements.txt`:

```powershell
py -m pip install --user -r bridge/native/windows/requirements.txt
```

`tools/find-node.sh` resolves Node for the macOS `.command` launchers from
`VIBECODING_NODE`, `PATH`, Homebrew and nvm; it does not search application bundles.

## Pair and run

On the Watch open `VibeCoding → Settings → Computers → Add Computer`, connect
it by USB, then:

```bash
pnpm bridge:pair          # USB + Security2 (SRP6a) pairing; code and Wi-Fi password are typed hidden
pnpm bridge:start         # daily start; reads the current user's runtime config
pnpm bridge:doctor        # checks Node, TLS runtime, Watch registry, Voice, Claude hook, BLE helper, USB
```

Secrets are never accepted as command-line arguments (they would end up in the
process list and shell history). For unattended pairing use `--secrets-stdin`
and pass one value per line on standard input: the pairing code, then the Wi-Fi
password (`--update-wifi` reads only the Wi-Fi password).

### Listen address

`pnpm bridge:pair --listen-host <IP>` chooses the address the HTTPS listener
binds. Without it, re-pairing keeps the address already in `runtime.json`; a
first pairing on Windows with exactly one LAN IPv4 address binds that address,
otherwise (several or no addresses, or macOS, where `.local` names resolve to
IPv6) it binds `::`.

Binding one address keeps the listener off VPN and other interfaces, at a cost:
if DHCP later gives the computer a different address, the Bridge cannot bind and
will not start until you re-pair with `--listen-host ::` or edit `listenHost` in
`runtime.json`. `VIBECODING_LISTEN_HOST` accepts any IPv4/IPv6 literal (and the
wildcards `::` / `0.0.0.0`).

The listener caps connections and slow requests, and answers a source address
that keeps failing authentication with `429` for a short while.

### Devices

```bash
pnpm bridge:devices                     # list paired Watches (id, role, enabled, paired time; never keys)
pnpm bridge:unpair --device <id>        # forget one Watch
pnpm bridge:unpair --all                # forget all Watches on this computer
```

A running Bridge re-reads the registry before authenticating, so an unpaired
Watch is refused on its next exchange; no restart is needed. Run `bridge:unpair`
on every computer the Watch was paired with if it is lost.

### Voice

```bash
pnpm bridge:voice-config               # Alibaba Cloud Model Studio (Bailian) workspace and API key
pnpm bridge:voice-smoke -- --audio test.wav
```

The API key stays in the current-user config directory; on Windows it is
encrypted with DPAPI (current user). Dictated text is reduced to a single line
with control characters removed before it is pasted, and is only pasted into
the window that is already in the foreground (never into a terminal chosen by
the Watch). Recordings are capped at ten minutes; retained audio from failed
uploads is deleted after `VIBECODING_VOICE_SPOOL_MAX_AGE_MINUTES` (default 30)
or when the spool exceeds 64 MiB.

### Autostart and logs

`pnpm bridge:autostart` previews a current-user login item and
`pnpm bridge:autostart -- --install` writes it. The Bridge then writes its own
log with `--log-file`, rotated at 5 MiB × 3. Re-run `--install` after upgrading
from an older version to switch to the rotating log.

### BLE

The Watch ships in **WI-FI ONLY**. BLE is for networks where the Watch cannot
reach the computer over Wi-Fi (for example a network that isolates clients). To
use it, build and register the native helper on the computer, start the Bridge,
then pick **BLE ONLY** or **AUTO** under VibeCoding → Settings → CONNECTION on
the Watch. The Watch still needs one Wi-Fi network entered at pairing, even if
it will only use BLE.

Windows 11 (current user, .NET 8 SDK; see [native/windows](native/windows/README.md)):

```powershell
dotnet publish .\bridge\native\windows\VibeCodingBleHelper\VibeCodingBleHelper.csproj -c Release -r win-x64 --self-contained true
pnpm bridge:ble-helper-config -- --helper <absolute path to the published VibeCodingBleHelper.exe>
```

macOS (Xcode command line tools):

```bash
./bridge/native/macos/build-helper.sh
pnpm bridge:ble-helper-config          # defaults to the helper that script built
```

Restart the Bridge afterwards; `pnpm bridge:doctor` shows the helper as
configured, or `not configured (Wi-Fi only)` without one.

- **AUTO** switches to BLE after Wi-Fi/Bridge has been unreachable for 30
  seconds and then stays on BLE; it does not return to Wi-Fi by itself. Switch
  back in Settings, or restart the Watch.
- If the Watch cannot start BLE (its memory gate refuses, or the controller
  fails), it stays on Wi-Fi for five minutes before trying again, in BLE ONLY
  too; Settings shows `BLE COOLDOWN` meanwhile.
- One Watch per computer: the helper scans only for the name of the first
  enabled controller Watch in the device registry.
- Validation scope: Windows 11 has had about a month of daily use by the author
  (one Watch, one computer); the macOS helper has only had early, short
  verification and no long-term use. See [SECURITY.md](../SECURITY.md#ble-传输).

The helper path and its SHA-256 are stored in the current-user config. If you
override it with `VIBECODING_BLE_HELPER`, `VIBECODING_BLE_HELPER_SHA256` is
required too. The hash check guards against a replaced or corrupted helper; it
does not defend against another process running as you.

### DSH companion

`pnpm companion:token` generates, rotates and checks the token shared with the
DSH companion plugin; see
[the deployment guide](../docs/development/2026-09-30-official-deepseek-harness-adapter.md).

## Optional integrations that use unpublished interfaces

Two integrations rely on interfaces that their vendors have not published. They
are **off by default** and may break or conflict with the vendors' terms; enable
them only if you accept that.

| Variable | Effect when set to `1` | When off |
|---|---|---|
| `VIBECODING_ENABLE_CODEX_DESKTOP_IPC` | Forward Codex Desktop approvals to the Watch over the app's local pipe. The pipe server's executable is checked to be the installed Codex app first (`VIBECODING_CODEX_DESKTOP_DIR` for a non-Store install). | Codex Desktop approvals are answered on the desktop only. |
| `VIBECODING_ENABLE_CLAUDE_OAUTH_USAGE` | Read the Claude subscription usage windows with Claude Code's OAuth credential; may run `claude -p ok` in an empty temporary directory to refresh it. | The Claude rails show estimated spend from local transcripts, or N/A. |

## Deployment environment variables

Pairing writes a current-user `runtime.json`; without one, these can be set
explicitly:

```text
VIBECODING_HOST_ID
VIBECODING_TLS_KEY
VIBECODING_TLS_CERT
VIBECODING_DEVICE_REGISTRY
VIBECODING_LISTEN_HOST=<IP literal>|::|0.0.0.0
VIBECODING_PORT=9443
```

The device registry is versioned JSON with at most 8 devices, at most one of
which may control the computer. Device keys are 32 random bytes from pairing;
the repository contains no example keys and all-zero keys are refused.

## Tests and smoke checks

```bash
pnpm test                 # all Bridge tests (node --test)
pnpm smoke                # local capability and state projection
pnpm smoke:sessions       # read-only Codex/Claude discovery; prints counts only
```

Smoke commands print availability and counts, never titles, paths or session IDs.

## Security

See [SECURITY.md](../SECURITY.md) and
[the protocol security notes](../docs/security/protocol-security.md).
