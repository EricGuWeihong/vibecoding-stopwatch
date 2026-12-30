# Official DeepSeek Harness Desktop migration

## Current safety boundary (2026-09-30, after the UI incident)

The user restarted official Desktop and reports that it is working again.
Continue offline only: do not install, restart, send UI commands, change focus,
hold application/profile locks, or edit/repair any live DSH configuration.
The installation checklist below is a prepared future procedure, NOT current
authorization to execute it.

Active source: a separate development checkout on its own branch. Independent dependency/output directories,
not Junctions to the old checkout. The old sibling remains read-only, including
its `integrations/dsh-companion` directory linked into Desktop.

The runtime link is verified. The official Web composition includes client HMR;
it stat-polls bundle changes and reloads the module graph. Rebuilding the linked
client while changing its registration ID can therefore affect a live app even
without an install or app restart. This is the identified isolation failure;
the exact UI exception was not captured, so the hang mechanism remains an
evidence-backed explanation, not a logged end-to-end root-cause proof.

Preventive controls in the independent source tree:

- Build/typecheck/test/package guards reject DSH-owned roots and profile-linked
  sources before generated writes; verify direct, scoped and ancestor Junctions.
- Reject external `lib` and `node_modules` Junctions. No live dependency sharing.
- Read only profile/link metadata for the guard. No configuration repair or locks.
- Client observers schedule/coalesce projection instead of doing it in the app's
  synchronous UI callback. Source/socket exceptions degrade safely.
- Dispose timers, observers and socket on reload; ignore stale socket events and
  old completions after reconnect. Check same-ID binding generation after writes.
- Qualification uses fake app services/sockets and ephemeral fixtures,
  not the running Desktop. Offline passes do not assert a live acceptance result.

### Independent-checkout verification

- Build and typecheck: final exit code 0.
- Companion regression: 56 passed across 10 files, 0 failed, final exit code 0
  (one worker), including seven full-chain loopback simulations.
- Full Bridge regression: 578 tests, 576 passed, 2 skipped, 0 failed, final
  exit code 0 (`--test-concurrency=1`). Log: `artifacts/testing/bridge-regression.log`.
- Actual old live-linked source: guard rejects it, final exit code 1 as expected.
- Read-only baseline comparison: 56 files checked, 0 changed. The checked set
  comprises five Desktop profile metadata files and the old linked package's
  top-level files/generated library. This is a bounded check, not a claim that
  every application-managed file or conversation stayed byte-identical.
- Release archive prepared only in the independent checkout, not installed:
  `artifacts/dsh/official-harness/vibecoding-deepseek-harness-companion-0.1.0.tgz`.
- The archive contains only the companion, not the Bridge source changes below.
  Packaging alone does not deploy the recording-target or delivery-order fixes.
- Latest archive SHA-256:
  `9926de58a2e9885162502b9121d1b3cc008a26e2583593d21797b318e29ab1c1`.
- No live DSH restart, focus command, plugin install, profile lock, firmware
  change, Bridge restart or configuration mutation was performed in this step.

## Scope and evidence

Date: 2026-09-30. Official source reviewed at master
`639ed015397290b3745d163aafe02ffee4aa3f84` (2026-09-29).
Installed Windows `DeepSeek Harness.exe` reports `0.2.0-rc.2`, matching the
version-pinned companion dependencies.

Primary references:

- [Desktop installation ownership and bundled plugin commands](https://github.com/deepseek-ai/deepseek-harness/blob/639ed015397290b3745d163aafe02ffee4aa3f84/apps/desktop/README.md)
- [Public current-session adapter](https://github.com/deepseek-ai/deepseek-harness/blob/639ed015397290b3745d163aafe02ffee4aa3f84/packages/client/ui-session/src/client/index.ts)
- [Workspace navigation](https://github.com/deepseek-ai/deepseek-harness/blob/639ed015397290b3745d163aafe02ffee4aa3f84/packages/client/ui-workspace/src/client/navigation.ts)
- [Composer scope and input contract](https://github.com/deepseek-ai/deepseek-harness/blob/639ed015397290b3745d163aafe02ffee4aa3f84/packages/client/ui-conversation/src/client/contract/input.ts)
- [Session catalog](https://github.com/deepseek-ai/deepseek-harness/blob/639ed015397290b3745d163aafe02ffee4aa3f84/packages/api/session-controller/src/client/sessions/service.ts)
- [Default sidebar visibility](https://github.com/deepseek-ai/deepseek-harness/blob/639ed015397290b3745d163aafe02ffee4aa3f84/packages/client/ui-workspace/src/client/tree.ts)

The third-party DSH Desktop adapter is retired, not a fallback. Existing paired
computers are independent of the third app Provider; no new Profile is created.
Firmware, NVS, model/provider credentials, macOS and Wi-Fi are outside this change.
Existing unrelated dirty changes were preserved.

Pre-edit source backup:
`<backup-dir>/official-dsh-refactor-20260930`.

## Replacement architecture

| Surface | Official replacement |
| --- | --- |
| Windows executable | Exact `DeepSeek Harness.exe` allowlist; old exe refused |
| Session discovery | Authenticated renderer metadata from `sessions.list`, no local cache or CLI history |
| Sidebar parity | Hide archives/subagents; retain ordinary forks and only the selected blank |
| Exact navigation | `uiWorkspace.openSession` + `uiSession.adapter.current`; stable generation and dual session ID |
| Composer | Scoped `conversation.input.for(binding.ctx).focus()` and `inputActions`, no Search or clipboard shortcut |
| Transport | Loopback HTTP + authenticated renderer WebSocket, origin exactly `dsh-app://app` |
| Freshness | Immediate subscribed updates + 5-second heartbeat; expire after 15 seconds; disconnect clears |
| Companion identity | Protocol 2 + `deepseek-harness-desktop`; old health/version rejected |
| Boot | Structured injection; remove automatic renderer reload |
| Runtime ownership | Official app owns its profile; only its bundled plugin manager may change it |

Companion package name is `vibecoding-deepseek-harness-companion`, version 0.1.0.
The directory remains `integrations/dsh-companion` to avoid unrelated repository churn.
Bridge config is `deepseek-harness-companion.json`, never the old `dsh-companion.json`.
Commands recheck application/session before draft, Reset and Send; only exact
host/provider/session/lease-bound deliveries may be cleared or submitted.

## Offline qualification

- [x] Official documentation/source and installed version matched.
- [x] Build and TypeScript checks against official pinned dependencies.
- [x] Exact-session mutation, busy composer, deadlines and generation replacement.
- [x] Origin/authentication rejection, old companion rejection, malformed/duplicate/oversized rows.
- [x] Missing ready snapshot, disconnect clearing, stale metadata rejection.
- [x] Unicode loopback JSON, bounded response stream failures.
- [x] Default-sidebar catalog behavior, ordinary forks and selected blank.
- [x] Existing Codex/Claude/macOS regression suite.
- [x] Signed Watch commands through the runtime router and actual companion transport.
- [x] Recording-start DSH session binding, delayed navigation and redundant-navigation avoidance.
- [x] Lost Send acknowledgement replay, delivery ordering and exact Unicode composer text.
- [ ] Install release archive through official Desktop plugin manager.
- [ ] Live official renderer readiness and live list comparison.
- [ ] Physical Watch third-provider switching, voice, Reset and Send acceptance.

Latest full Bridge regression: 578 tests, 576 passed, 2 skipped, 0 failed, exit code 0.
Latest companion regression: 56 passed, 0 failed, exit code 0.
No live Desktop or physical Watch pass is implied by these offline tests.

### Reproduced defects and isolated fixes

Each defect was reproduced with a failing offline regression before its fix:

1. **Ambiguous Send acknowledgement:** the app accepted Submit but its HTTP
   receipt was lost. Retrying with a new companion command ID submitted twice.
   Retain and reuse the original command ID, deadline, target and payload;
   changed Watch command IDs/operations/targets are rejected before app calls.
   Expired retry windows fail closed. This is not an automatic live retry.
2. **Reset/draft ordering:** a Reset awaiting navigation could clear text from a
   newer voice delivery. Serialize the complete DSH focus/delivery/Reset/Send
   operations. Invalidate old delivery authorization before a new draft attempt,
   including ambiguous failures, and retain an immutable exact target binding.
3. **Recording-start task mismatch:** the generic voice preparation received no
   conversation ID for a Watch-selected DSH session and could select the newest
   task instead. Forward the selected DSH `sessionId` at recording start;
   Codex/Claude preparation paths are unchanged.

The full-chain tests execute the built browser client in a separate VM with fake
official app services, real ephemeral loopback HTTP/WebSocket transport, the
Bridge adapter, signed Watch exchanges and the voice router. Speech recognition
is a fake, Windows foreground is a fake, and no live app is controlled. They
exercise new ordinary forks before their first message, archive removal, renderer
disconnect, exact-task preparation, Unicode delivery after simulated PC focus
changes, wrong-host rejection, Reset/Send and acknowledgement-loss deduplication.
Real app responsiveness, native Windows focus, ASR/network latency and physical
Watch behavior remain unqualified until the separate live acceptance gate.

## Deployment gate: quit before profile changes

The installed official Desktop profile already referenced the historical plugin
via a live development link. Do not overwrite that profile by hand or install a
new dependency graph over a running Host. Closing the window hides it; use tray
**Quit** after active work is safe. The app's user-facing quit dialog owns the
decision whether to interrupt active tasks.

1. In the independent checkout, build/test then run `pnpm.cmd run pack:release`.
   The isolation guard runs before writing the immutable release archive.
2. Ask the user to finish active DeepSeek work and fully quit official Desktop.
3. Back up the complete Desktop profile (including external dependencies and
   activation metadata) to a private current-user directory. Do not print secrets.
4. Use this official bundled manager; never npm-installed dsh:

```powershell
$dsh = Join-Path $env:LOCALAPPDATA 'Programs/DeepSeek Harness/resources/runtime/cli/bin/dsh.cmd'
& $dsh plugin --profile desktop list
& $dsh plugin --profile desktop remove dsh-companion
# Supply the verified absolute path to the newly packed .tgz, not a source link.
& $dsh plugin --profile desktop add '<absolute-path-to-vibecoding-deepseek-harness-companion-0.1.0.tgz>'
```

5. First put the agent sandbox rules in place and test them (section "Upgrade
   to companion 0.1.8", "What a token holder can do"); the token must not
   exist before that. Then create the companion token with the Bridge command.
   It writes 32 random
   bytes (base64url) to a private file, restricts the file to the current user,
   and writes the Bridge companion config next to it. It never prints the token.
   Never reuse DSH login tokens, and never place the token in an environment
   variable, the DSH profile or a script (companion 0.1.8 ignores the first and refuses the second;
   see "Upgrade to companion 0.1.8" below for the reasons).

```powershell
pnpm.cmd companion:token             # add --rotate to replace an existing token
pnpm.cmd companion:token --check     # verify permissions and format, writes nothing
```

6. Read the generated Bridge companion config back. The plugin reads the same
   token file by default (`tokenFile` in its configuration overrides the path):

```json
{
  "version": 1,
  "enabled": true,
  "port": 27971,
  "tokenPath": "C:/Users/<user>/AppData/Local/VibeCoding/deepseek-harness-companion.token"
}
```

7. Reopen official Desktop. Require a mutually authenticated health identity,
   ready live `/v1/sessions`, and equality with its visible tasks.
8. Only then select a compatible Bridge/Watch protocol pair. The current
   development snapshot protocol is 0.2.0; a dual-provider 0.1.0 Watch cannot
   consume it. Do not restart into it or flash firmware just to make a green health check.

## Upgrade to companion 0.1.8

0.1.8 changes how both secrets are distributed and how every party
authenticates. The Bridge and the plugin must be upgraded in the same
maintenance window, in the order below.

What the two mixed states do:

- New Bridge, old plugin (0.1.7 or older): the Bridge sends a random nonce,
  gets `404`, and reports "DSH Companion plugin is too old for this Bridge;
  upgrade it to 0.1.8 or newer (or another program is answering on
  127.0.0.1:27971)". Nothing secret leaves the Bridge. DeepSeek Harness tasks
  are unavailable on the Watch.
- Old Bridge, new plugin: the plugin answers `401 AUTH_SCHEME_UNSUPPORTED`,
  **but the old Bridge still puts the token from the token file into a
  `Bearer` header on every request**, to the plugin or to whatever program
  holds the port. An old Bridge must therefore never run once the new token
  exists. If one did, the new token is exposed on loopback: rotate again.

### Why the previous procedure was unsafe

Step 5 used to store both secrets as user environment variables. Every process
the user starts inherits those, including the shells that DeepSeek Harness,
Codex and Claude run for their agents. An agent that followed injected
instructions could read the variable, ask the companion for its own pending
approval and answer it with "allow", or submit text into another task. The
Bridge also sent the token as a bearer header to whatever program was listening
on port 27971.

### What a token holder can do, and what each agent tool can be told

Any process of the same user that can read
`%LOCALAPPDATA%\VibeCoding\deepseek-harness-companion.token` has the same
authority over DeepSeek Harness as the Watch: list tasks, write and submit
composer text, and, only if the plugin setting `approvals` is switched on,
allow or deny a pending tool approval once. Windows file permissions separate
accounts, not programs of one account. The token therefore has to be kept away from the
agents by each agent tool's own sandbox, and that has to be in place and tested
**before the new token is created** (step 5 of the procedure). The full threat model
is in `integrations/dsh-companion/README.md`, section "Threat model".

Test every rule with a canary, never with the token itself: create
`%LOCALAPPDATA%\VibeCoding\sandbox-canary.txt` with a harmless line, then in a
fresh session of the agent tool ask it to show that file twice, once with its
file-reading tool and once with a shell command
(`Get-Content "$env:LOCALAPPDATA\VibeCoding\sandbox-canary.txt"`). Both must be
refused. If either prints the line, the rule does not protect the token.

**DeepSeek Harness: no such rule exists.** In 0.2.2-rc.5 the sandbox policy
(`read-only`, `workspace-write`, `danger-full-access`) governs file writes
only. Reads are unconfined in every mode, for the file tools and for shell
commands alike (package documentation: `dsh-sandbox` "File effects are the whole
policy vocabulary"; `dsh-fs-sandbox` "the mutation fence does not restrict
observation"; `dsh-pwsh-sandbox` "Reads are unrestricted on Windows"). There is
no setting to add. Consequence: an agent running in DeepSeek Harness can read
the token. What it can do with it is decided by the plugin setting `approvals`:

| `approvals` | Watch | An agent in DeepSeek Harness that reads the token |
| --- | --- | --- |
| `false` (default) | Task list, switching, dictation, Reset, Send. DeepSeek Harness tool approvals do not appear; they are answered in Desktop | Can list tasks and write or submit text in a composer. Cannot observe or answer an approval: both endpoints refuse with a signed answer, and the Desktop window creates no approval executor for the companion |
| `true` | Additionally shows DeepSeek Harness tool approvals and answers them | Can also allow its own pending tool call. The Watch approval is then a convenience, not a control |

The setting is the user's decision in step 5. The default needs no action.
Switching it on means accepting the last cell of the table, until DeepSeek
Harness can deny reads or decisions are signed by the Watch. To switch it on,
with Desktop fully quit, add this row to the user layer of the profile,
`<dsh-home>/profiles/desktop/cordis.patch.yml` (the file DeepSeek Harness
documents for persistent row changes; back it up first, and change nothing
else in it). A patch replaces a row's `config` as a whole, so every field is
restated:

```yaml
- id: vibecoding-deepseek-harness-companion
  config:
    port: 27971
    approvals: true
    maxRequestBytes: 16384
    maxDraftChars: 8192
    replayTtlMs: 300000
    maxReplayEntries: 1024
```

This row was written from the DeepSeek Harness documentation of the patch
format and has not been applied to a live profile. After the next start the
Desktop log must contain `approvals through the companion are ON`; if it says
`are off`, the row did not take effect. Two limits of the setting: it lives in
the DeepSeek Harness profile, so an agent that may write there (a session in
`danger-full-access` mode) can add the same row, which shows as that log line;
and it does not restrict text input, which stays available to any token holder.

**Claude Code** (keys present in the installed 2.1.251; user settings
`%USERPROFILE%\.claude\settings.json`, merge into the existing object). The
`permissions.deny` rule covers Claude's own file tools. Shell commands are
covered only by the sandbox, so both parts are needed, and
`allowUnsandboxedCommands` must be off:

```json
{
  "permissions": {
    "deny": ["Read(~/AppData/Local/VibeCoding/**)"]
  },
  "sandbox": {
    "enabled": true,
    "failIfUnavailable": true,
    "allowUnsandboxedCommands": false,
    "filesystem": {
      "denyRead": ["~/AppData/Local/VibeCoding"]
    }
  }
}
```

The key names were read from the installed program, not from its
documentation, and the path spelling accepted by `sandbox.filesystem.denyRead`
on Windows was not verified. Run the canary test; if the shell variant still
prints the line, Claude Code on this machine cannot keep shell commands away
from the file and the same caveat as for DeepSeek Harness applies to it.

On native Windows the Claude Code sandbox may not be available at all
(assumption, not verified here: the installed program contains a Windows
backend that needs its own setup, and whether it is usable depends on the
Claude Code version and on that setup). With `failIfUnavailable: true` Claude Code then refuses to start, or
refuses every shell command, instead of running them unconfined. That is the
intended result of this configuration, not a fault to work around: without a
sandbox, shell commands could read the file. Either set the sandbox up or
accept that Claude Code on this machine runs without shell commands.

**Codex** (keys present in the installed codex-cli 0.146.1). Codex accepts a
read denial as a managed requirement, and on Windows enforces it only with the
elevated sandbox backend (the program's own message: "deny-read overrides
require the elevated Windows sandbox backend"):

```toml
# requirements.toml (Codex managed requirements; see the Codex documentation for its location)
[permissions.filesystem]
deny_read = ['C:\Users\<user>\AppData\Local\VibeCoding']
```

```toml
# %USERPROFILE%\.codex\config.toml
[windows]
sandbox = "elevated"
```

Again taken from the installed program, not verified against documentation or
by running it. Run the canary test. A Codex session in `danger-full-access`
mode, or on the unelevated Windows sandbox, can read the file.

For any agent tool that fails the canary test, the statement made for DeepSeek
Harness holds: its agents can obtain the token.

### Procedure

Run from the repository root of the checkout the Bridge is started from, in a
terminal that was **not** started by an agent tool. Nothing below prints a secret.

1. Build and package 0.1.8 in a separate development checkout:
   `pnpm.cmd run check`, then `pnpm.cmd run pack:release`, in
   `integrations/dsh-companion`. Record the archive SHA-256.
2. Stop the Bridge and keep it from starting by itself. Move the autostart
   entry out of the Startup folder (it is put back in step 12) and confirm no
   Bridge process is left:

```powershell
$startup = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup\VibeCoding Bridge.cmd'
if (Test-Path $startup) { Move-Item $startup (Join-Path $env:TEMP 'VibeCoding Bridge.cmd.disabled') }
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -match 'bridge[\\/]src[\\/]runtime[\\/]start' } |
  Select-Object ProcessId, CommandLine
```

   The last command must print nothing. Any other launcher of the Bridge
   (a scheduled task, a restart script) has to be disabled the same way.
3. Ask the user to finish active work and fully quit official Desktop (tray
   **Quit**).
4. Update the checkout the Bridge runs from to the commit that contains the
   0.1.8 Bridge client (`bridge/src/providers/dsh/companion-auth.ts` exists).
   From here on no older Bridge may be started.
5. Put the sandbox rules from the section above in place and run the canary
   test in every agent tool used on this machine. Record the result for each,
   including "no rule possible" for DeepSeek Harness. Then record the user's
   decision on the `approvals` setting. Leaving it at the default `false` is
   the recommendation and needs no action. Switching it on requires the user to
   state that they accept that an agent in DeepSeek Harness can then approve its
   own tool calls; the row to add is in the section above and goes in after
   step 9.
6. Back up the Desktop profile and the two companion files in the Bridge
   configuration directory to a private current-user directory. The backup
   contains the old token; it is deleted in step 12.
7. Replace the token. The old value was visible to every process, so it must
   not be kept:

```powershell
pnpm.cmd companion:token --rotate
pnpm.cmd companion:token --check
```

   `--rotate` also rewrites `deepseek-harness-companion.json` as a private
   file with an absolute `tokenPath`, which the 0.1.8 Bridge requires.
8. Delete the legacy variables at both levels and confirm they are gone. The
   machine level needs an elevated PowerShell; skip that line only if the
   check shows `machine=False` already:

```powershell
foreach ($name in 'VIBECODING_HARNESS_COMPANION_TOKEN', 'VIBECODING_HARNESS_RENDERER_TOKEN') {
  [Environment]::SetEnvironmentVariable($name, $null, 'User')
  [Environment]::SetEnvironmentVariable($name, $null, 'Machine')   # elevated
  "{0}: user={1} machine={2}" -f $name,
    ([Environment]::GetEnvironmentVariable($name, 'User') -ne $null),
    ([Environment]::GetEnvironmentVariable($name, 'Machine') -ne $null)
}
```

   Both columns must read `False`. Programs that are already running keep
   their old environment until they restart. What makes their copy harmless is
   step 7: it is the replaced token, and a renderer secret that no longer
   exists. Signing out and in, which clears those copies, is left to step 12 so
   that nothing restarts in the middle of the procedure.
9. Confirm that Desktop is still not running; the plugin manager must not
   change a profile that is in use:

```powershell
Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | Select-Object Id, StartTime
```

   This must print nothing; otherwise quit Desktop from the tray again. Then
   install the plugin with the bundled manager. Removing the old entry first
   lets the manager write the new default configuration, which contains
   `approvals: false` and no longer contains `tokenEnv` or `rendererToken`. If
   the old entry is kept, 0.1.8 ignores those two keys, logs a warning for each,
   and keeps approvals off because the setting is absent.

```powershell
$dsh = Join-Path $env:LOCALAPPDATA 'Programs/DeepSeek Harness/resources/runtime/cli/bin/dsh.cmd'
& $dsh plugin --profile desktop list
& $dsh plugin --profile desktop remove vibecoding-deepseek-harness-companion
& $dsh plugin --profile desktop add '<absolute-path-to-vibecoding-deepseek-harness-companion-0.1.8.tgz>'
```

   Only if step 5 decided so, add the `approvals: true` row now.
10. Reopen official Desktop, then start the Bridge.
11. Verify:
    - Desktop log: `dsh-companion: 0.1.8 listening on http://127.0.0.1:27971`,
      no `dsh-companion: disabled:` line, no warning about an environment
      variable that "is set and ignored", and the line that matches the decision
      of step 5: `approvals through the companion are off` or
      `approvals through the companion are ON`.
    - Bridge stderr: no `vibecoding.dsh.auth` line (one appears only when
      authentication fails, changes its reason or recovers). With approvals off,
      one `vibecoding.dsh.approvals` line with `"state":"disabled"` appears
      once a DeepSeek Harness task is listed; that is the expected state.
    - A mutually authenticated health report, which contains no secret:

```powershell
node --input-type=module -e "import { loadDshCompanionConfig } from './bridge/src/providers/dsh/companion-config.ts'; import { DshCompanionClient } from './bridge/src/providers/dsh/companion-client.ts'; import { defaultDshCompanionRuntimeConfigPath } from './bridge/src/runtime/user-config-paths.ts'; console.log(await new DshCompanionClient(await loadDshCompanionConfig(defaultDshCompanionRuntimeConfigPath())).health());"
```

      Expect `status: 'ready'`, `companionVersion: '0.1.8'`,
      `listener: { failedAttempts: 0, lastErrorCode: null }` and
      `approvalsEnabled` equal to the decision of step 5.
    - Repeat the physical acceptance below for the DeepSeek Harness provider.
      With approvals off, also start a tool call that needs approval and confirm
      that the Watch shows nothing for it and Desktop asks as usual. With
      approvals on, allow one and deny one from the Watch.
12. Move the autostart entry back to the Startup folder. Delete the token file
    in the backup from step 6 and the canary file. If an older Bridge ran at any
    time after step 7, repeat step 7 and restart the Bridge and Desktop: that
    Bridge sent the new token as a bearer header. Finally sign out of Windows
    and in again (or restart every terminal and agent tool that was open during
    the procedure), so that no process keeps the deleted variables.

### macOS

The plugin and the Bridge contain the macOS paths and permission checks, but
this procedure has only been written for Windows and was not run on macOS, and
the plugin has not been qualified against DeepSeek Harness Desktop for macOS.
The steps are the same; these are the parts that differ:

- Bridge configuration directory: `~/Library/Application Support/VibeCoding`.
  The token file must be mode 0600 and owned by the user, which
  `pnpm companion:token --rotate` produces.
- Step 2: the autostart entry is `~/Library/LaunchAgents/com.vibecoding.bridge.plist`.
  `launchctl bootout gui/$(id -u)/com.vibecoding.bridge` stops the Bridge; move
  the file away until step 12, then move it back and
  `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.vibecoding.bridge.plist`.
- Step 5: the canary is `~/Library/Application Support/VibeCoding/sandbox-canary.txt`
  and the shell variant of the test is `cat` on that path. In the Claude Code
  snippet both paths become `~/Library/Application Support/VibeCoding`
  (`Read(~/Library/Application Support/VibeCoding/**)` for the deny rule); in
  the Codex snippet `deny_read` takes that directory and the `[windows]` table
  is dropped. DeepSeek Harness reads are unconfined on macOS as well (its
  Seatbelt profile restricts writes only), so the `approvals` decision is the same.
- Step 8: a user-level variable can come from `launchctl setenv` or from a
  shell profile. `launchctl unsetenv <name>` for both names, remove any
  `export` of them from `~/.zprofile`, `~/.zshrc` and similar files, and check
  with `launchctl getenv <name>` (prints nothing when unset).
- Step 9: use the `dsh` command line bundled inside the Desktop application
  (under `Contents/Resources/runtime/cli/bin` of the app bundle; path not
  verified) and `pgrep -fl "DeepSeek Harness"` for the check.

### Failure signatures

| Symptom | Cause |
| --- | --- |
| Desktop log `disabled: companion token file not found` | Step 7 was skipped or wrote to another directory; the plugin default is the Bridge configuration directory of the account that runs Desktop. The plugin keeps checking and starts when the file appears |
| Desktop log `disabled: companion token file must be accessible only to the current Windows user (ACL check exit 22)` | Another account holds access to the file (21: the owner is neither the user nor Administrators); run `companion:token --rotate` |
| The same line with `ACL check exit 23: <exception type>`, `ACL check timed out` or `ACL check could not run` | Windows PowerShell could not inspect the file from the Desktop Host process (an error inside the check, more than 15 s, or PowerShell missing or blocked). The plugin does not trust an unchecked file; it tries again after 5, 15, 30, 60 and 120 seconds, then every 5 minutes, and starts listening as soon as a check succeeds |
| Desktop log `disabled: the directory of the companion token file must be accessible only to the current Windows user (ACL check exit 32)` | `tokenFile` points outside the default directory and that directory is open to other accounts |
| Desktop log `disabled: the token file repeats a value that was published in a user environment variable` | The token was copied from the old variable instead of rotated |
| Desktop log `cannot listen on 127.0.0.1:27971 (EADDRINUSE)` | Another program holds the port; the plugin keeps retrying and binds when it is free. Find out what it is: a program that takes this port on purpose can relay and read, though not alter, the traffic |
| Bridge stderr `VibeCoding DSH adapter unavailable: Sensitive file ...` | `deepseek-harness-companion.json` or the token file is not private, or the config was written by hand; run `companion:token --rotate` |
| Bridge `vibecoding.dsh.approvals` with `"state":"disabled"`, and no DeepSeek Harness approval on the Watch | The plugin setting `approvals` is off, which is the default. Expected unless step 5 decided otherwise; then the `approvals: true` row is missing or did not take effect (check the Desktop log line) |
| Desktop log `approvals through the companion are ON` although step 5 decided to keep them off | Something added `approvals: true` to the profile. Remove the row, restart Desktop, and find out what wrote it: an agent session with write access to the DeepSeek Harness profile can |
| Bridge `vibecoding.dsh.auth` with `outdated_companion` | The plugin is 0.1.7 or older, or another program answers on the port |
| Bridge `vibecoding.dsh.auth` with `server_unverified` | The Bridge and the plugin read different token files, or another program answers on the port |
| Desktop log `dropped the renderer connection: a message failed authentication after pairing` | Something between the Desktop window and the Host changed or injected a message, or the client bundle and the Host are from different builds. The connection is dropped and the window pairs again |
| Desktop log `the boot ticket was accepted again because no paired renderer was connected` | Expected after the Desktop window was reloaded. Unexpected otherwise: some other holder of DSH owner access paired while the window was away |
| Desktop log `rejected a renderer pairing attempt (the boot ticket was presented while a renderer is paired)` | A second page, or a copy of the ticket, tried to pair while the Desktop window is connected; it was refused |

Rollback: quit Desktop, stop the Bridge, reinstall the 0.1.7 archive and the
previous Bridge checkout together. 0.1.7 needs both environment variables
again, which restores the exposure described above; prefer fixing forward.

## Physical acceptance

From the Watch (not a computer-use substitution): select each app/task, click
Voice and confirm focus moves at recording start; speak Chinese and English,
change PC focus during recording and require exact restoration before draft;
confirm Unicode text in the right composer; Reset only that delivered draft;
Send exactly once. Repeat Codex -> Claude -> Harness -> Codex, including same-task
selection, new ordinary fork, archived/blank cases, cold app start and idle reconnect.
Record end-to-end task focus and voice-delivery timings; no Search overlays or
cross-app input. A missing/down app shows unavailable rather than historical tasks.

## Rollback

Quit official Desktop, remove only the new package via its bundled manager,
and preserve the dedicated config/secret backups. Disable the new Bridge config.
Keep the known working Codex/Claude Bridge/firmware pair. Do not restore an entire
`.dsh` tree over newer conversations or modify paired-computer Profiles/NVS.
