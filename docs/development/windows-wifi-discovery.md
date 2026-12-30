# Windows Wi-Fi Bridge discovery

## Scope and invariants

Wi-Fi and BLE remain user-selected transports. A network's client isolation is
not a property of the computer and must not make that computer BLE-only.
This change adds a Windows-only hostname publisher; it does not modify macOS
networking, certificate identity, authentication, firmware, or profile storage.

The paired `runtime.json` host ID owns a stable DNS alias. For example,
`desktop-example` maps to `vibecoding-desktop-example.local`. The editable Watch
display label `Surface Laptop` is not a DNS address. Long IDs and punctuation
normalisation receive a deterministic hash suffix to avoid name collisions.

New Windows pairing defaults to that name rather than a DHCP address. Trusted
maintenance also uses the configured Bridge ID, even if the OS computer was
renamed. An explicit `--bridge-host` remains available for networks where local
discovery is unavailable; it is not the automatic default.

## Publication, reconnect and trust

The Bridge answers hostname A/ANY questions on eligible physical IPv4 LAN links.
It does not broadcast pairing keys, Wi-Fi passwords, sessions or credentials.
Address records are short-lived; old records receive TTL-zero goodbyes when the
network changes or publication stops. Address/interface polling and socket
recovery do not replace or terminate the existing HTTPS/BLE runtime.

The physical-adapter inventory uses read-only Windows registry metadata and
hardware-bus checks, cached for 60 seconds. Five-second address reads do not
launch a subprocess; occasional inventory refresh remains bounded. The inventory
uses only built-in .NET/console operations, not slow NetAdapter/CIM or JSON module
imports. No administrator access, execution-policy changes or security software
exceptions are required by this implementation.

Local multicast reception stays enabled on Windows so the computer's own DNS
resolver can reach the publisher. The publisher processes queries, not its own
response announcements; enabling this does not create a reply loop.

The Watch's existing HTTP reconnect path resolves through lwIP, which may use
cached DNS answers until their TTL expires. Instant recovery after a DHCP change
is therefore not promised. End-to-end network-change timing needs physical
Watch testing, separate from deterministic publisher tests.

Discovery is a location hint, never an authorization grant. The existing pinned
certificate (`common_name=localhost`), session identity, HMAC and anti-replay
checks still authenticate exchanges. DNS failure must not disable those checks
or silently change the user's transport selection.

## One-time migration of a previously stored Windows IP

Publishing a name cannot rewrite an old URL already stored on a Watch. Migrate
only the active Surface Laptop profile using its existing trusted USB endpoint.
Do not re-pair, rotate TLS, rewrite all profiles, or flash firmware for this step.

1. Back up the actual Windows configuration directory, including `runtime.json`,
   `devices.json`, certificate/key and voice/BLE configuration. Verify backup
   identities and retain current Watch rollback coverage; an old flash backup
   is historical evidence, not proof of current profile contents.
2. Connect the Watch by USB; in Computers select the already-paired Surface
   Laptop. Return to VibeCoding Settings and press the right action **Open** to
   enter **UPDATE WI-FI** (180-second maintenance window). Connection is transport
   selection, not USB maintenance.
3. From the active project in an interactive Windows terminal, run:

   ```powershell
   npm.cmd run bridge:pair -- --port COM11 --update-wifi --no-start
   ```

   Use the actual `--config-dir` when it differs from `%LOCALAPPDATA%\VibeCoding`.
   Input the real current Wi-Fi SSID and password at the local prompts; the
   password is hidden. Never put a password in command history or chat, or use
   a dummy/empty password as a substitute.
4. The encrypted `maint-wifi` request updates only the active host's route
   override and adds/updates the supplied Wi-Fi network. Wi-Fi credentials are
   shared on the Watch: the password for an existing SSID is replaced. Other
   computer profiles, pairing keys and Windows configuration files are not
   rewritten by maintenance. On success the Watch reloads its existing receiver.

The maintenance CLI uses `maint-info` rather than the first-pairing `proto-ver`
endpoint. It checks the selected profile against the existing registry before
asking for credentials, and rejects another computer's profile without writes.

## Acceptance checks

- Deterministic: stable names; Windows defaults; unchanged Mac selection;
  exact-name queries; physical-link routing; address changes; offline/online;
  bounded error recovery; complete close; no config/key/profile writes.
- LAN runtime: a separate multicast query resolves the advertised alias to the
  current LAN address; a pinned-certificate HTTPS request using that resolved
  address succeeds. Local probes are not evidence that the Watch is connected.
  Run `npm.cmd run bridge:wifi-smoke` against the running Bridge. Before activation,
  `npm.cmd run bridge:wifi-smoke -- --stage` tests a temporary publisher which is
  closed afterward; it does not restart the live Bridge or update Watch settings.
- Physical Watch: Wi-Fi-only task retrieval, task navigation and short voice
  input; Bridge restart; Watch restart; real network/DHCP change; BLE-only
  regression. Confirm Mac profile identities/selection remain unchanged.

Do not mark the physical checks passed based on publication logs, listener
readiness, cached Tasks, or offline unit tests.

## Verified checkpoint: 2026-10-29

- Focused regression: 63/63 passed, final process exit code 0; unrelated original
  voice/firmware worktree edits were not changed by this work.
- Independent review: no remaining verified P1/P2 host implementation blocker.
- Staged publisher: multicast A response 28 ms; original certificate verification
  succeeded, with expected GET 404 for the POST-only exchange endpoint.
- Bridge restarted using the existing desktop launcher; restart exit code 0.
  Probe of the actual running publisher (no injected network snapshot) returned
  an A response in 7 ms and verified pinned TLS. This is local multicast wire
  evidence, not an external Watch/phone or real DHCP-change test.
- Windows runtime, registry, certificate/key, voice and BLE configuration matched
  the private backup byte-for-byte after restart. Backup directory:
  `%LOCALAPPDATA%\VibeCoding\backups\windows-mdns-20261029-130613`.
- Pending: trusted USB migration of the Watch's stored Surface URL, current Wi-Fi
  credentials entered locally by the user, and physical Watch Wi-Fi acceptance.
  No firmware flash or Watch configuration write was performed in this checkpoint.
