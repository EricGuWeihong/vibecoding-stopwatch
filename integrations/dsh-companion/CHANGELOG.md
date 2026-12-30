# Changelog

## 0.2.2

### Fixed

- The renderer relay reconnects when its socket was closed without a close
  event reaching the page, or has been connecting for 15 seconds; the
  5-second heartbeat checks it. Seen on DSH 0.4.0-rc.1, where the relay
  dropped between commands and the page never reconnected. The relay's close
  code is logged to the Desktop console.

## 0.2.1

### Fixed

- DSH 0.4 hands the client module a synced-configuration Proxy whose every
  field reads as a reference, so the renderer relay never connected. Config
  values are now read through `get()` and used only when they have the right
  type; otherwise the Host's boot ticket applies.

## 0.2.0

Supports DeepSeek Harness Desktop `>=0.4.0-rc.1 <0.5.0-0` only; companion
0.1.x remains the build for Desktop 0.2.x. Authentication and the endpoints are
unchanged.

### Changed

- The client module injects `uiSession:sessionStatus`, the associated service
  that holds the task status table from DSH 0.4 on (Cordis refuses the property
  read without it).
- Mark read uses the public `sessionStatus.mark(sessionId, false)` instead of
  the private fields Desktop 0.4 removed.
- `pnpm run compat` checks the 0.4 shapes; `scripts/probe-installed-runtime.mjs`
  loads the built entries in the installed runtime, read-only, and talks to its
  own throwaway listener with the challenge-response authentication.

## 0.1.10

Feature release on top of 0.1.8; the plugin and the Bridge are upgraded
together. (0.1.9 was not released on its own.) Supported DeepSeek Harness
Desktop releases are unchanged.

### Added

- **Waiting state.** A `/v1/sessions` row may carry `waiting`
  (`approval`, `question`, `plan-review`, `input` or `reply`); absent means the
  task is not waiting. The Bridge shows such a task as needing attention.
- **Question cards.** `GET /v1/questions` and `POST /v1/questions/respond`
  observe an open `ask_user_question` or plan-review card and answer it with
  the original option labels. They use the same challenge-response
  authentication and signed responses as every other endpoint, travel over the
  authenticated renderer frames, and do not depend on the `approvals` setting.
  Cards that need free text or carry an approval intent are reported as not
  answerable here. An answer carries the Host's deadline and the renderer
  refuses it once that has passed.
- **Mark read.** `POST /v1/sessions/read` clears Desktop's "finished, not yet
  looked at" mark of one task; `501 MARK_READ_UNSUPPORTED` when this Desktop
  build keeps the mark elsewhere.
- Health capabilities report `questions` and `markRead`.

## 0.1.8

Security release. The plugin and the Bridge must be upgraded together; neither
side talks to the other's previous version. Supported DeepSeek Harness Desktop
releases are unchanged (`>=0.2.2-rc.5 <0.3.0-0`).

### Changed

- **Approvals through the companion are off by default.** New setting
  `approvals` (boolean). While it is off, the two approval endpoints answer
  `403 APPROVALS_DISABLED` (signed), the renderer creates no approval executor,
  and the Bridge shows no DeepSeek Harness approval on the Watch. DeepSeek
  Harness cannot keep its agents from reading the token file, so with the
  setting on an agent running there can approve its own tool calls. A profile
  that had approvals working under 0.1.7 must set `approvals: true` to keep
  them; see "Approvals setting" in the README.
- **The Bridge token is read only from a private file.** Default:
  `deepseek-harness-companion.token` in the Bridge configuration directory, the
  file the Bridge already uses; `tokenFile` selects another absolute path. The
  Host checks that the file is a regular file readable only by the current user
  before it reads it, and keeps checking at increasing intervals while the file
  is missing or refused.
- **Environment variables no longer carry secrets.**
  `VIBECODING_HARNESS_COMPANION_TOKEN` and `VIBECODING_HARNESS_RENDERER_TOKEN`
  are ignored, removed from the Host process environment at start, and reported
  in the log. A token file that repeats a value found in one of them is refused.
- **`config.token` is rejected.** `config.tokenEnv` and `config.rendererToken`
  are ignored with a warning so that a profile written by 0.1.7 still loads.
- **HTTP authentication is mutual HMAC challenge-response.** The token is never
  sent. A challenge authorizes one request and expires after 10 seconds; the
  proof covers the method, the request target and the body; every response is
  signed. New endpoint `POST /v1/auth/challenge`. `Authorization: Bearer` gets
  `401 AUTH_SCHEME_UNSUPPORTED`.
- **The renderer pairs by challenge-response with a rotating key, and every
  message after the handshake is authenticated.** The WebSocket upgrade carries
  no credential (subprotocol `vibecoding-v3`). Both sides derive per-direction
  session keys from the pairing key and both nonces; from the Host's `ready` on,
  each message is a frame with a sequence number and a MAC. A message that is
  not a valid, in-order frame ends the connection, on either side. A program
  that relays the handshake between the renderer and the Host can therefore not
  add, alter, replay or reorder anything.
- **The value injected into the index page is a boot ticket** created per Host
  process. It is accepted only while no paired renderer is connected (a
  reloaded Desktop window pairs again by itself; a copy cannot displace the
  working renderer), each such use is logged, and the pairing rotates at once.
  The client deletes the injected global when it reads it, executes nothing on
  a socket that is not paired, and gives up on a socket that has not paired
  within two seconds.
- **Liveness and timing on the renderer channel.** The Host sends a `ping`
  frame every 5 seconds and the renderer hangs up after 15 seconds without a
  valid frame. The Host counts a socket as the renderer only after a first
  valid frame from it. Approval requests carry the Host's deadline and the
  renderer refuses them once it has passed.
- **The server proof covers the protocol version, the scheme and the challenge
  lifetime.** One connection may hold two unused challenges; the Bridge repeats
  an exchange once when its challenge was lost before use.
- **Tokens are checked for structure.** Values that cannot be 32 random bytes in
  base64url, and obvious placeholders such as a repeated character, are refused
  by the plugin and the Bridge.
- **A failed bind is retried** with a logged error code and backoff up to 30
  seconds instead of leaving the plugin dead until Desktop restarts.
- Health reports `companionVersion` and `listener`
  (`failedAttempts`, `lastErrorCode`).
- A renderer that replaces the connected one is logged with its generation,
  which counts per Host process and is never reused. Rejected pairing attempts
  and rejected frames are logged at most once a minute.
- A connection that sends nothing is closed after 2 seconds and an incomplete
  request header 2 seconds after its first byte; a socket that has not said
  `hello` is dropped after one second.

### Added

- `companion:token` command in the Bridge
  (`bridge/src/providers/dsh/companion-token-cli.ts`): creates, rotates or
  checks the private token file and the Bridge companion configuration.
- README sections "Threat model", "Token provisioning", "Authentication" and
  "Renderer pairing".

### Fixed

- `pnpm-workspace.yaml` carried the placeholder `esbuild: set this to true or false`
  and release-age exclusions for DSH 0.2.0-rc.2. No dependency needs an install
  script (esbuild is not installed; vitest 4 runs on vite 8 with rolldown), so
  the entry is now `false`, and the exclusions list the pinned 0.2.2-rc.5 packages.

### Upgrade notes

- Generate a new token with `companion:token --rotate`; the previous one was
  readable by every process through the user environment.
- Delete both user-level environment variables.
- DeepSeek Harness cannot deny its agents read access to the token file (its
  sandbox governs writes only). Approvals are therefore off after the upgrade;
  read "Threat model" and "Approvals setting" in the README before switching
  them on.
- For a non-default `tokenFile` the directory must be private too. The Bridge
  requires an absolute `tokenPath` and a private `deepseek-harness-companion.json`;
  `companion:token` writes both that way.
- See `docs/development/2026-09-30-official-deepseek-harness-adapter.md`,
  section "Upgrade to companion 0.1.8".

## 0.1.7

- Runtime version, baseline and renderer capability report in health.
- `engines.dsh` accepts the whole 0.2 line; execution-time capability checks.
