# Official DeepSeek Harness Desktop Companion

This package supports only the official DeepSeek Harness Desktop, releases
`>=0.4.0-rc.1 <0.5.0-0` (verified against the installed 0.4.0-rc.1; companion
0.1.x remains the build for Desktop 0.2.x).
Third-party DSH Desktop, its 0.1.7 engine, HTTP renderer origins and CLI history
discovery are intentionally unsupported.

## Verified upstream contract

Source reviewed at official master commit
`639ed015397290b3745d163aafe02ffee4aa3f84` (2026-09-29).
See the [official Desktop documentation](https://github.com/deepseek-ai/deepseek-harness/blob/639ed015397290b3745d163aafe02ffee4aa3f84/apps/desktop/README.md).

The official Electron renderer is `dsh-app://app`, the normal Host port is
19387, and `dsh://open` raises the application but does not select a Session.
This companion therefore uses public client services instead of keyboard Search
or a guessed per-session deep link:

- Navigate: `ctx.uiWorkspace.openSession(sessionId)`.
- Observe: `ctx.uiSession.adapter.current.getSnapshot()` (not private `current`).
- Match both `binding.key` and `binding.props.sessionId`, plus stable binding generation.
- Focus the scoped composer through `binding.ctx.conversation.input.for(binding.ctx).focus()`.
- Draft/Clear/Submit: exact binding's `inputActions.setDraft(text)` / `submit()`.
- Task catalog: `ctx.sessions.list`, `ctx.workspaces.list` and `ctx.uiSession.sessionStatus`.
  From DSH 0.4 the status table is the associated service `uiSession:sessionStatus`
  (`@deepseek-ai/dsh-client-ui-session-status`); the client module injects that key,
  without which Cordis refuses the property read.
- Mark read: `ctx.uiSession.sessionStatus.mark(sessionId, false)`, the public action
  behind the row menu's Mark as read (Host reading records shared by every client).

Default-sidebar visibility is reproduced: archived and subagent rows are hidden;
ordinary forks are retained; among blank sessions only the selected one is shown.
Metadata is bounded to 32 recent rows and excludes message bodies. New sessions,
forks, archives, selection and running-state changes publish immediately; a
5-second heartbeat refreshes freshness, not the historical file cache.

## Security and lifecycle

The Node host and browser-safe client are separate entry points. Browser bundle
registration uses the upstream module loader; it has no Node runtime imports.
The normal structured `webserver/index-inject` supplies only a renderer boot
ticket, never the Bridge token.
No automatic page reload is injected; slow boots do not destroy drafts.

- Loopback-only listener: `127.0.0.1:27971`. A failed bind is logged with its
  error code and retried (1, 2, 4, 8, 15, then every 30 seconds) until the port
  is free; `listener` in the health report keeps the count of failed attempts.
- `POST /v1/auth/challenge`, `GET /v1/health`, `GET /v1/sessions`,
  `POST /v1/command`, `GET /v1/approvals`, `POST /v1/approvals/respond`,
  `GET /v1/questions`, `POST /v1/questions/respond`, `POST /v1/sessions/read`.
  The two approval endpoints refuse unless the plugin setting `approvals` is
  switched on (see "Approvals setting"); the question and mark-read
  endpoints are described under "Waiting state and questions".
- Companion protocol `2` (separate from the Watch protocol).
- Identity: `applicationId: deepseek-harness-desktop`.
- The Bridge and the Host authenticate each other with HMAC challenge-response;
  the shared token is never sent (see "Authentication").
- The renderer pairs with the Host by HMAC challenge-response over a key that
  changes on every connection, and every message after that is a sequenced
  frame with a MAC under keys only the two of them can derive (see "Renderer
  pairing").
- Renderer socket accepts exactly `dsh-app://app`; no legacy HTTP, shell, missing or null origin.
  The Origin check keeps other web pages out. A local program can send any
  Origin, so it is the pairing key, not the Origin, that identifies the renderer.
- Replaced/disconnected renderers invalidate their snapshots and pending commands.
  A replacement is logged with its generation.
- Snapshots expire after 15 seconds. Connected socket alone never implies a usable task list.
- Commands are serialized, deadline-bounded, cancelled with the Bridge request, and guarded
  before focus, before mutation, after focus and after mutation.
- Identical command-ID retries replay one receipt; changed payload/target is refused.
- Bridge retains host/provider/session/lease binding for Reset and Send.
- Bridge serializes complete DSH focus/draft/Reset/Send operations so a delayed
  Reset cannot erase a later voice draft. A new delivery attempt revokes the old
  delivery authorization even if navigation or drafting fails.
- If Submit was accepted but its receipt was lost, a matching Bridge retry keeps
  the original companion ID, target, payload and deadline. Changed or expired
  retries fail closed; no automatic second submission is issued.
- Recording-start preparation forwards the Watch-selected DSH session ID, not a
  fallback to the newest task. Codex/Claude preparation behavior is unchanged.

## Threat model

The companion lets a holder of the Bridge token read the Desktop task list and
write and submit text in a task's composer. It can also answer an open question
card (`ask_user_question` or a plan review) by choosing among the options the
card offers, and mark a finished task read; cards that carry an approval intent
are not answerable this way. If the plugin setting `approvals`
is switched on, the holder can also answer a pending tool approval with "allow
once" or "deny"; the token is then equivalent to sitting at the Desktop
keyboard. The setting is off by default.

What the design protects against:

- A program that occupies `127.0.0.1:27971` before or instead of the Host. The
  Bridge sends it nothing but a random nonce, because it cannot prove the token.
  The Desktop renderer sends it a key id and a nonce and then hangs up.
- A program that sits between the two ends of either channel, for example one
  that took the port first, accepted the other side, and then connected on to
  the Host once the Host could bind. It can pass the authentication messages
  along, so both ends do authenticate each other through it. What it cannot do is
  add, change, replay, reorder or redirect anything afterwards: every Bridge
  request and response carries a MAC bound to a single-use challenge, and every
  renderer message is a sequenced frame under session keys derived from a key
  the relay does not have. It can read what passes (nothing is encrypted: task
  titles, working directories, draft text and the tool call shown for approval),
  and it can delay or cut the connection.
- A copy of the value injected into the index page. It is accepted only while
  no paired renderer is connected, so it cannot take over from the renderer that
  is working; see "Renderer pairing" for what it can still do.
- Secrets in the environment or the profile. Nothing is read from either. The
  Host removes the two legacy variables from its own environment, which only
  keeps processes it starts later from inheriting them; the actual protection is
  that a token file repeating one of their values is refused, so the exposed
  value has to be replaced.

What it does not protect against:

- **Any process of the same user that can read the token file has the full
  authority of the token.** File permissions restrict other accounts, not
  other programs of the same account. This includes a coding agent with file
  access, in DeepSeek Harness or in any other tool. With `approvals` off, an
  agent that is talked into it by injected instructions can read the file, list
  tasks and write or submit text in a composer. With `approvals` on, it can
  also observe its own pending approval and allow it.
- **DeepSeek Harness itself cannot be told to keep its agents away from the
  file.** In DeepSeek Harness 0.2.2-rc.5 the sandbox policy governs writes only; reads
  are unconfined in every mode, including `read-only` (the DSH packages say so:
  `dsh-sandbox` "File effects are the whole policy vocabulary", `dsh-fs-sandbox`
  "the mutation fence does not restrict observation", `dsh-pwsh-sandbox` "Reads
  are unrestricted on Windows"). This is why approvals through the companion
  are off by default: switched on, a Watch approval is a convenience and a
  second pair of eyes for an agent running in DeepSeek Harness, not a boundary
  that agent cannot cross.
- A party that already holds DSH owner access (a signed-in browser of the Host,
  a script in the Desktop page) can obtain the boot ticket and pair as the
  renderer whenever the real one is not connected.
- Reading of loopback traffic by a program in the middle, as described above.
- A program that can debug or inject into the Desktop or Bridge process.

What to do about it on a machine where agents run:

- Deny agent tools read access to the Bridge configuration directory
  (`%LOCALAPPDATA%\VibeCoding` on Windows, `~/Library/Application Support/VibeCoding`
  on macOS, `$XDG_CONFIG_HOME/vibecoding` elsewhere) in every agent tool that can
  express it, before the token exists. The deployment document has snippets for
  Codex and Claude Code and a test to run in each tool.
- Leave `approvals` off unless that risk is accepted; see "Approvals setting".
- Never put the token into a user environment variable, a profile, a script or
  a repository. Rotate it (`companion:token --rotate`) after any exposure.

Options considered for narrowing "same user means approval authority":

| Option | Decision |
| --- | --- |
| Only a party that passes the challenge-response obtains approval observations and may answer them | Implemented. It removes the token from the wire and from the environment. It does not stop a process that reads the token file. |
| Accept approval requests only from the Bridge process, by looking up the owner of the client TCP port | Not implemented. Node has no API for it; it needs `netstat`/PowerShell per request and compares a command line the caller controls. Rejecting descendants of the Desktop process tree is defeated by starting the client through WMI or a scheduled task, and it would refuse a Bridge that was restarted from a Desktop terminal. |
| Require a signature from the Watch on every decision, verified by the Host against the paired Watch key | The only option that removes the Bridge and every local process from the trust base: the Host would need a public key only, and nothing on the computer could produce a decision. Needs firmware and pairing changes; not part of this package. |

## Approvals setting

`approvals` in the plugin configuration (boolean; the default configuration
written at install time contains `approvals: false`) decides whether the
companion relays tool approvals at all.

| | `approvals: false` (default) | `approvals: true` |
| --- | --- | --- |
| `GET /v1/approvals`, `POST /v1/approvals/respond` | `403` with error code `APPROVALS_DISABLED`, signed like every authenticated answer; the renderer is not asked | Answered through the renderer |
| Renderer | Told `approvals: false` in the authenticated `ready` frame; creates no approval executor and answers any approval request with `APPROVALS_DISABLED` | Creates the executor for this connection |
| Bridge | Offers no DeepSeek Harness approval to the Watch, logs one `vibecoding.dsh.approvals` line (`"state":"disabled"`), asks again once a minute | Shows approvals on the Watch |
| Health | `approvalsEnabled: false` | `approvalsEnabled: true` |
| Desktop log at start | `approvals through the companion are off` | a warning: `approvals through the companion are ON` |
| Task list, switching, draft, Reset, Send | unaffected | unaffected |

Only the literal `true` switches it on; any other value that is not a boolean
disables the plugin with an error. Switching it on means accepting that every
program able to read the token file, including an agent running in DeepSeek
Harness, can then allow tool calls. The deployment document shows the profile
row that sets it. The setting lives in the DeepSeek Harness profile: an agent
session that may write there can switch it on, and the warning line in the
Desktop log is how that shows. It does not limit text input, which every token
holder keeps.

## Token provisioning

The token lives in one private file that both sides read at start:

- Windows: `%LOCALAPPDATA%\VibeCoding\deepseek-harness-companion.token`
- macOS: `~/Library/Application Support/VibeCoding/deepseek-harness-companion.token`
- Linux: `$XDG_CONFIG_HOME/vibecoding/deepseek-harness-companion.token`

Create it from the repository root. The command writes the token file and the
Bridge configuration next to it, restricts both to the current user, and never
prints the token:

```powershell
pnpm.cmd companion:token            # first time
pnpm.cmd companion:token --rotate   # replace an existing token
pnpm.cmd companion:token --check    # verify permissions and format, write nothing
```

The Host refuses to start its listener, with a `dsh-companion: disabled: ...`
line in the Desktop log, when the file is missing, is a link, is readable by
another account (Windows ACL: only the current user, SYSTEM and Administrators
may own it or hold access; elsewhere: mode 0600 and owned by the user), holds a
value that is not 32 random bytes in base64url, holds an obvious placeholder
(repeated characters, short repeating patterns, alphabet runs), or repeats a
value found in a legacy environment variable. For any path other than the
default one the directory must be private as well, because whoever can write a
directory can replace a file in it. On Windows the check runs the system's
`powershell.exe` by its full path under `%SystemRoot%` and compares SIDs; if the
system directory is unknown the check fails instead of searching `PATH`.

The Host checks again after 5, 15, 30, 60 and 120 seconds and then every
5 minutes, so a file that is created or repaired while Desktop is running is
picked up without a restart. `tokenFile` in the plugin configuration selects
another absolute path; the Bridge side is `tokenPath` (absolute) in
`deepseek-harness-companion.json`, which must itself be private. Both sides read
the token once, when they start: restart the Bridge and Desktop after rotating it.

Removed in 0.1.8:

- `VIBECODING_HARNESS_COMPANION_TOKEN` and `VIBECODING_HARNESS_RENDERER_TOKEN`.
  A user-level variable is inherited by every process the user starts,
  including the shells of supervised agents. The variables are ignored and
  reported once in the log. Delete them for the user account and rotate the
  token: only rotation makes the copies that other processes still hold useless.
- `config.token`. A token in the DSH profile is readable by every agent tool
  with file access, so the plugin refuses to start with it.
- `config.tokenEnv` and `config.rendererToken` are ignored with a warning, so a
  profile written by 0.1.7 keeps loading.

## Authentication

Every request takes two round trips. `K = HMAC-SHA256(token, "vibecoding-dsh-companion auth-key v1")`;
all nonces, ids and MACs are base64url without padding; MAC input fields are
joined with a single line feed.

```
Bridge                                                        Host (plugin)
  | POST /v1/auth/challenge                                      |
  |   {"protocolVersion":"2","clientNonce":<32 bytes>}           |
  |------------------------------------------------------------->|
  |   200 {"protocolVersion":"2","scheme":"hmac-sha256-v1",      |
  |        "companionVersion","challengeId":<16 bytes>,          |
  |        "serverNonce":<32 bytes>,"expiresInMs":10000,         |
  |        "serverProof"}                                        |
  |<-------------------------------------------------------------|
  | verify serverProof; stop here if it is wrong                 |
  |                                                              |
  | GET|POST <target>                                            |
  |   authorization: VibeCoding-HMAC-SHA256                      |
  |     challenge=<challengeId>, proof=<requestProof>            |
  |------------------------------------------------------------->|
  |                      remove the challenge, verify the proof  |
  |   <status> <body>                                            |
  |   x-vibecoding-proof: <responseProof>                        |
  |<-------------------------------------------------------------|
  | verify responseProof; discard the response if it is wrong    |
```

| MAC | Input fields |
| --- | --- |
| `serverProof` | `"server-hello v1"`, protocolVersion, scheme, challengeId, clientNonce, serverNonce, expiresInMs (decimal) |
| `requestProof` | `"request v1"`, challengeId, clientNonce, serverNonce, METHOD, request target including the query, lowercase hex SHA-256 of the body |
| `responseProof` | `"response v1"`, challengeId, clientNonce, serverNonce, decimal status, lowercase hex SHA-256 of the body |

- A challenge authorizes exactly one request. It is removed when a request
  names it, whether or not the proof is valid, and expires after 10 seconds.
- The server proof covers every field of the challenge response the Bridge acts
  on, so the scheme, the version and the lifetime cannot be changed in transit.
  `companionVersion` is informational and not covered.
- At most 128 challenges are outstanding, and at most two per TCP connection;
  beyond that the oldest is dropped. A local program that opens connection after
  connection can still push the Bridge's pending challenge out before it is
  used. The Bridge then receives `401` without a proof, which the Host only
  sends before it has looked at a request, and repeats the exchange once with a
  new challenge. A program that keeps flooding can deny service this way, as it
  can by holding the port; it gains nothing else.
- A connection that has sent nothing after 2 seconds, or no complete request
  header 2 seconds after its first byte (checked every second), is closed, and
  a kept-alive connection after 1 idle second, so
  idle sockets cannot be parked on the listener. The listener accepts up to
  1024 connections; that bound exists for descriptor exhaustion only.
- The challenge endpoint is the only unauthenticated one. It returns a nonce,
  the proof and the package version, and refuses requests that carry an Origin.
- Responses to requests that failed authentication carry no proof, and the
  Bridge discards them. A `Bearer` header gets `401 AUTH_SCHEME_UNSUPPORTED`.
- A Bridge that meets companion 0.1.7 or older gets `404` for the challenge
  and reports "DSH Companion plugin is too old for this Bridge; upgrade it to
  0.1.8 or newer (or another program is answering on 127.0.0.1:27971)": nothing
  proves who sent an unauthenticated 404. It never falls back to sending the token.
- The Bridge writes one `vibecoding.dsh.auth` line to stderr when
  authentication starts failing, changes its reason, or recovers.

Test vectors are in `test/server.test.ts` and
`bridge/test/dsh-companion-auth.test.ts` for this protocol, and in
`test/renderer-relay.test.ts` for renderer pairing and frames.

## Renderer pairing

The Host creates a random boot ticket per Host process and places it in the
structured index injection. Desktop collects that table once when the Host
becomes ready and hands it to its own window. The same table is also rendered
into the index page of any browser that passes DSH's own sign-in to the Host's
HTTP listener, so the ticket is treated as known to every DSH owner.

Handshake (WebSocket subprotocol `vibecoding-v3`, no credential in the HTTP
upgrade; these four messages are plain JSON):

```
renderer                                                     Host
  | hello {rendererId, keyId, clientNonce}                     |
  |----------------------------------------------------------->|
  |             challenge {rendererId, serverNonce, serverProof} |
  |<-----------------------------------------------------------|   or pairing.rejected {code}
  | verify serverProof; hang up if it is wrong                 |
  | auth {rendererId, proof}                                   |
  |----------------------------------------------------------->|
  |                    verify; derive session keys, next key   |
  |                          frame 1: ready {generation}       |
  |<-----------------------------------------------------------|
  | frame: capabilities, snapshot, rotated {proof}             |
  |----------------------------------------------------------->|
  |                          frame: rotation.confirmed         |
  |<-----------------------------------------------------------|
```

| Value (pairing key used as ASCII) | Definition |
| --- | --- |
| `keyId` | first 16 characters of HMAC(key, `"renderer key-id v1"`) |
| `serverProof` | HMAC(key, `"renderer server-proof v1"`, rendererId, clientNonce, serverNonce) |
| `auth` proof | HMAC(key, `"renderer client-proof v1"`, rendererId, clientNonce, serverNonce) |
| next key | HMAC(key, `"renderer next-key v1"`, clientNonce, serverNonce), base64url |
| `rotated` proof | HMAC(next key, `"renderer rotated v1"`, clientNonce, serverNonce) |
| session key | HMAC(key, `"renderer session v1"`, rendererId, clientNonce, serverNonce), 32 raw bytes |
| host-to-renderer key | HMAC(session key, `"renderer host-to-renderer v1"`), 32 raw bytes |
| renderer-to-host key | HMAC(session key, `"renderer renderer-to-host v1"`), 32 raw bytes |
| frame | `{"v":1,"n":<sequence>,"mac":<frame MAC>,"body":"<JSON text of the message>"}` |
| frame MAC | HMAC(direction key, `"renderer frame v1"`, direction, n (decimal), body) |

`direction` is `host-to-renderer` or `renderer-to-host`. Fields are joined with
a single line feed; nonces and MACs are base64url without padding.

Message authentication after the handshake:

- Everything after `auth` is a frame, starting with the Host's `ready`. Each
  direction has its own key and its own sequence, which starts at 1 and must
  increase by exactly one.
- A message that is not a frame, a frame whose MAC does not verify, and a frame
  that is repeated, skipped or out of order end the connection (Host: close
  code 4004; the renderer hangs up) and nothing in it is used. There is no
  resynchronisation: the renderer reconnects and pairs again, which yields new
  keys and new sequences, so frames of an earlier connection are useless.
- The session keys depend on the pairing key and on both nonces. A program that
  passed `hello`, `challenge` and `auth` along unchanged has neither the key nor
  the means to choose the nonces of both ends, so it cannot compute them. The
  renderer treats a socket as paired only when the first frame is a valid `ready`.
- The renderer publishes no session data and executes no command, approval or
  snapshot request before that point, and gives up on a socket that has not
  reached it two seconds after opening. The Host drops a socket that has not
  said `hello` after one second or finished pairing after two.
- The Host counts a socket as the paired renderer only once it has received a
  first valid frame on it, which must arrive within two seconds of `ready`.
  A program that passes the handshake along and then keeps `ready` to itself
  therefore does not occupy the seat, and does not block the boot ticket.
- The Host sends a `ping` frame every 5 seconds. A renderer that has received
  no valid frame for 15 seconds hangs up and pairs again, so a program that
  keeps the renderer's socket open after the Host side is gone cannot hold it
  in a "paired" state. Having asked a socket to close, the renderer stops
  reading it and reconnects after 3 seconds whether or not the close completes.
- A frame proves who sent a message and in which order, not when. Requests
  whose timing matters therefore carry their own deadline. `approval.request`
  has `deadlineAt`, the wall-clock millisecond at which the Host stops waiting
  (at most 2 seconds ahead). The renderer does not carry out a request that is
  past it, has none, or claims a longer wait, and answers
  `APPROVAL_REQUEST_EXPIRED`; by then the Host has told the Bridge that the
  decision was not applied. Wall-clock time is used because the Host and the
  renderer are separate processes on one machine: they share that clock and no
  monotonic one. A clock step in between makes a request look expired or too far
  ahead, and it is refused either way. Composer commands already carry
  `expiresAt` and are checked the same way.
- Frames are authenticated, not encrypted.

Key rotation and the boot ticket:

- Both sides derive the next key on every pairing; it is never transmitted.
  The renderer proves it with `rotated`, the Host answers `rotation.confirmed`
  and from then on accepts only that key. Until the confirmation arrives the
  Host accepts both the key just used and the derived one, and the renderer
  keeps both, so a dropped connection never locks the renderer out.
- The boot ticket is accepted only while no paired renderer is connected. A
  Desktop window that was reloaded, or a client module that starts with nothing
  else, pairs with it again; the Host logs "the boot ticket was accepted again
  because no paired renderer was connected" with the new generation, and the
  pairing rotates at once as above, which retires every key of the earlier page.
- While a renderer is paired, the ticket is refused with
  `RENDERER_ALREADY_PAIRED`. A copy of the ticket therefore cannot displace the
  working renderer. It can pair in a gap, when the real renderer is not
  connected; the real renderer is then refused until that connection ends, and
  the Watch shows whatever that party reports. Only a DSH owner can hold the
  ticket, and a DSH owner can answer approvals in DeepSeek Harness directly.
- One renderer at a time. Desktop has one main window; a second page that loads
  the client is refused the same way and logs "another renderer is paired with
  the companion Host".
- `generation` counts completed pairings per Host process, across re-applied
  plugin instances, and is never reused.
- The client reads the injected global and deletes it in the same step, also on
  pages that are not the official Desktop. When the client module is disposed
  it hands its current keys to the next instance through the same global; that
  instance deletes them when it starts, and they are removed after five seconds
  if none does.
- Unpaired sockets are limited to four; when the limit is reached the oldest is
  dropped.
## Waiting state and questions

Each `/v1/sessions` row may carry an optional `waiting` field; absent means the
task is not waiting. It comes from `ctx.uiSession.sessionStatus`:
`approval`, `question` or `plan-review` for the matching pending interaction,
`approval` also for a question card that carries an approval intent (for example
an app authorization card, answerable only in Desktop),
`input` for any other pending interaction, and `reply` when DSH marks a stopped
task's completion unread (`completionUnread`) and it is not running. A read-only
review card does not count. The Host drops an unknown value, never the row.

`GET /v1/questions?sessionId=` and `POST /v1/questions/respond` mirror the
approval endpoints (same challenge-response authentication and signed
responses, no browser origin, generation-scoped renderer relay over the
authenticated frame channel, 30-second one-shot observation, no replay). They
do not depend on the `approvals` setting:

- An observation lists the open `ask_user_question` or plan-review card with its
  `kind`, the questions (`id`, `question`, optional `header`/`detail`,
  `multiSelect`, `options[{ label, description? }]`), `answerable` and an exact
  JSON `context`. Option labels are the original values, including any
  `(Recommended)` suffix; send them back unchanged. Closed cards, cards with no
  answer channel and read-only review cards give `questions: []`.
- `answerable` is false when any question needs free text (no options), has more
  than 16 or duplicate options, or carries an `approval` or unknown `intent`
  (an approval-intent card may offer a persistent grant), or when the card key
  (`requestId`) is longer than the 160 characters the Bridge and Watch carry;
  keys above 256 characters are not observed at all. Answering it returns
  `QUESTION_NOT_ANSWERABLE_HERE`; answer it in Desktop.
- A response echoes the observation identity and `context` plus
  `answers: [{ id, selected: [label, ...] }]`: exactly one entry per question,
  at least one original label each, at most one for a single-select question.
  Free text (`custom`) and skipping are not supported. Refusals are 409
  (`QUESTION_ANSWERS_INCOMPLETE`, `QUESTION_ANSWER_INVALID`,
  `QUESTION_ANSWER_EMPTY`, `QUESTION_SINGLE_SELECT`,
  `QUESTION_REPLACED_OR_CHANGED`, `QUESTION_STALE_OR_RESPONDED`, ...); an
  unconfirmed settlement is 503 and is never retried. As for approvals, the Host
  tells the renderer until when it waits; an answer that reaches the renderer
  after that, or without it, is refused with `QUESTION_REQUEST_EXPIRED` and
  nothing is answered.
- Content larger than the observation bound (12 000 UTF-8 bytes, which also
  keeps the response inside the default 16 KiB body) is
  `QUESTION_CONTEXT_TOO_LARGE`, never shortened. Long plan-review plans often
  exceed it.
- On the Watch, a question, option or detail longer than its display field is
  shortened with an ellipsis and stays answerable; the answer still names the
  original labels. A card that carries an approval intent is never answerable
  on the Watch.

`POST /v1/sessions/read` with `{ protocolVersion, commandId, sessionId }`
clears Desktop's "finished, not yet looked at" mark of one task. It is
idempotent (`cleared: false` when the task was already read) and answers
`501` with `MARK_READ_UNSUPPORTED` when this Desktop build keeps the mark
somewhere the companion does not expect; nothing is changed then. As for
questions and approvals, only a task the Watch catalog lists (top-level, not
archived) is touched: any other id is refused with `409` `SESSION_NOT_LISTED`,
and `503` `CATALOG_NOT_READY` while Desktop's task list is still loading.

`GET /v1/health` capabilities add `questions` and `markRead`
(ok / missing / unobserved).

## Build and qualification

Run only in a separate development checkout. The user's
running Desktop and all its configuration are read-only. Do not build in a source
directory linked into a live profile; the isolation guard refuses it before writes.

```powershell
node scripts/assert-isolated.mjs
pnpm.cmd install --ignore-scripts --frozen-lockfile
pnpm.cmd run build
pnpm.cmd run test
pnpm.cmd run compat   # checks the Desktop installed on this machine
pnpm.cmd run pack:release
```

`engines.dsh` accepts the whole 0.4 line and refuses 0.5, so a Desktop update
within 0.4 does not unload the companion. Companion 0.2 cannot load on Desktop
0.2/0.3: the `uiSession:sessionStatus` inject key does not exist there. Safety inside that range comes
from execution-time checks, not the version number:

- an unknown composer phase or binding shape is refused with
  `RUNTIME_CAPABILITY_MISSING` before any navigation or write;
- submit succeeds only when the composer empties; an unclassifiable change, or a
  binding change after submit was called, is `SUBMIT_OUTCOME_UNKNOWN` (503). The
  companion caches that answer per command ID, so a Bridge retry never submits
  twice; the user is asked to check Desktop instead;
- navigation targets only Sessions the Watch catalog may list; a catalog that is
  not ready yet answers `CATALOG_NOT_READY` (503);
- drafts or submits that would run a DSH slash command are refused;
- approvals with unknown fields or from Sessions with an unknown origin stay in
  Desktop.

`GET /v1/health` reports `companionVersion`, `approvalsEnabled`, `listener`,
`runtimeVersion`, `baselineRuntime` and the renderer's
`capabilities` (`composer`, `approvals`, `questions`, `markRead`: ok / missing /
unobserved) for display only; readiness is unchanged. `markRead` is `unobserved`
until Desktop's Host reading baseline arrives. After a Desktop update,
`pnpm.cmd run compat` checks the installed release: version inside the range, the
shipped approval and question value contracts, the `uiSession:sessionStatus` key and
`mark()`, and the composer source roster and phase set. It does not run the composer.
`scripts/probe-installed-runtime.mjs` (run with the Desktop executable and
`ELECTRON_RUN_AS_NODE=1`, see its header) loads the built host and client entries in
the installed runtime and its Cordis, read-only.
`baselineRuntime` is the release verified this way. The type-only devDependencies are
still pinned to 0.2.2-rc.5 declarations (the members the adapter compiles against did
not change; the rest is shape-guarded at run time) and are not shipped as a second
Host runtime.

Offline mocks and protocol tests are not physical Watch acceptance. Complete
Desktop plugin installation, ready live metadata, exact task switching, Unicode
draft, Reset and one Send on the physical Watch before calling this delivered.
The full-chain offline tests use the actual built client and loopback transport,
but fake app services, foreground control and speech recognition. The companion
archive does not contain or deploy the Bridge-side fixes.

## Installation and rollback

Use only the Desktop-bundled `resources/runtime/cli/bin/dsh.cmd`; npm-installed
dsh must not manage the Desktop-owned profile. Fully quit Desktop first (closing
the window only hides it), back up the profile, then use the official
`plugin --profile desktop` commands. Never hand-edit `cordis.yml`,
`cordis.patch.yml`, lockfiles, model credentials or conversation storage.

New package name: `vibecoding-deepseek-harness-companion`.
New Bridge configuration: `%LOCALAPPDATA%/VibeCoding/deepseek-harness-companion.json`.
Secret: one token in `deepseek-harness-companion.token` next to it (see "Token
provisioning"), not any product or historical companion token. The plugin and
the Bridge must be upgraded together: 0.1.8 does not accept the bearer header
of an older Bridge, and the 0.1.8 Bridge does not talk to an older plugin.

See the [migration and physical acceptance checklist](../../docs/development/2026-09-30-official-deepseek-harness-adapter.md).
Rollback removes/disables only the new plugin via the bundled manager and
removes its dedicated Bridge configuration. Existing Codex/Claude, macOS/Wi-Fi,
paired-computer profiles and NVS remain unchanged.
