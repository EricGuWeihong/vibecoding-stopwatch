# DSH approval contract evidence and integration handoff - 2026-11-03

## 2026-12-02 re-validation for Desktop 0.2.2-rc.5 (companion 0.1.6)

The sections below the line are the original 0.2.1-rc.3 evidence; their line numbers and hashes are historical.

- Desktop CLI, `dsh-client-ui-approval` and `dsh-user-approval` are **0.2.2-rc.5**; cordis is 4.1.0.
- The UI `client.js` is now minified to 4 lines. `PendingApproval` and `settlePendingComposer` are cut by brace balance instead of formatting; members are unchanged (`sessionId`, `kind`, `key`, `toolName`, `callId`, `reason`, `displayReason`, `result`, `answerable`, `answer(outcome)`, abort and duplicate-settlement rejection) and `delegate()` is present. Outcomes remain exactly `allowed-once` and `rejected`.
- SHA-256: UI `client.js` `8d6621cf7cf7b9d5ffbb1396e123bbe891026cf31509cd741d0e32a76233a99b`; Host `dsh-user-approval/lib/index.js` `45b7c170b6897f15a338037b1951997a1b99018c30b5fc95f7e08ad798075be2`.
- Behaviour change handled in 0.1.6: submit now freezes the draft in phase `sending` until the Host admits the prompt. The executor waits for the draft to clear, returns `SUBMIT_REJECTED_BY_HOST` when the composer returns to a mutable phase with the draft intact, and treats a prompt still in flight at its deadline as submitted.
- Offline gates: typecheck, build and **123 passed / 14 files**. Live Desktop acceptance has not been run.
- From 0.1.7 the SHA-256 pins above are historical. The installed-archive checks moved to `test/compat/installed-desktop.test.ts` (`pnpm run compat`): version inside `engines.dsh` and the approval value behaviour, with no hash pins. `pnpm run check` no longer reads the installed Desktop.

---

## Exact installed identities (read-only inspection)

- Installed companion: `<dsh-home>/profiles/desktop/node_modules/vibecoding-deepseek-harness-companion/package.json`, version **0.1.4**.
- The separate `.../node_modules/dsh-companion` is the old **0.1.0** junction into the sibling live source. It was not modified or built.
- A source backup of 0.1.4 was taken before the change: `<backup-dir>/dsh-companion-0.1.4-source`.
- Desktop SDK: `<desktop-install-dir>/resources/app.asar`, archive entries `dsh/node_modules/@deepseek-ai/dsh-client-ui-approval` and `dsh-user-approval`, both **0.2.1-rc.3**.
- The global CLI user-approval package is **0.1.1-rc.2** and was NOT used as the permission contract.

## Public observation and one-shot response

Independent pinned session declarations under this package's real `node_modules`:

- `@deepseek-ai/dsh-client-ui-session/lib/types/client/index.d.ts`: lines 14-28 define opaque request key/kind/session and the declaration-merged pending union; lines 29-37 define `SessionStatus.pendingInteraction`; lines 148-149 expose `UiSession.sessionStatus` as a `HostObservable` (`getSnapshot` / `subscribe`).
- `@deepseek-ai/dsh-api-session-controller/lib/types/client/contract/sessions.d.ts`: public `ISessions.binding(id)` borrows an already-retained exact generation without acquisition.
- `.../sessions/service.d.ts`: lines 78-86 define `SessionBinding` and public `eventSource`/`ctx`/`sessionId`.
- `.../contract/events.d.ts`: public `SessionEventWindow.entries`, bounded locally with no history/network read.
- `@deepseek-ai/dsh-session/lib/types/types.d.ts`: lines 350-361 define complete `tool/call` identity and verbatim `arguments`. This ancillary dependency is 0.2.1-rc.2; the installed Controller/UI dependencies are pinned 0.2.1-rc.3. The adapter uses the public event source, not a private Session log.

The shipped approval package manifest declares `/client` types, but the Desktop archive omits its `.d.ts` files. Do NOT claim those missing approval declarations were read or that the private class is exported. The integration uses a checked structural face of the value already published through public `UiSession.sessionStatus`; there is no invented service method or new Remote waterfall listener.

Verified exact shipped implementation, `dsh-client-ui-approval/lib/client.js` (archive-relative lines):

- 152-201: pending value carries `sessionId`, `kind`, unique `key`, `toolName`, optional `callId`/`reason`/`displayReason`, and the requesting signal.
- 207-208: `answerable` returns `!settled`.
- 214-220: `answer(outcome)` resolves the existing waiting request, with no new tool or model invocation.
- 240-251: abort ends that value; `finish` throws on duplicate settlement and sets settled synchronously before resolving.
- 284-308: exact session derived with `ctx.sessions.scopeOf(owner)`; pending object published by `registerPendingInteraction` and removed on completion.
- 343-357: the official UI owns the scoped `approval/request` listener. Companion does not intercept it, instantiate its class, or register another answerer.
- Outcomes are exactly **`allowed-once`** and **`rejected`**. Never use `setPolicy`, `setApprovalPolicy`, or broad grants.

Immutable SDK SHA-256 evidence:

- UI `client.js`: `6149f7ae714c84e8d91fda2c6905390526e22ea61dba2bb58b68f0d633566538`
- Host `dsh-user-approval/lib/index.js`: `6a5ad1ba3c3dc3abbbae52e6c8c4463970ee0c1c8988cebb0d5cf2acd17ee90b`

`approval-sdk-contract.test.ts` reads these immutable entries and evaluates ONLY the detached pending-value class in a mock VM. This validates the adapter against the actual implementation, including withdrawal and duplicate response; it does not execute the app, plugin apply, Remote channel, or a live request. SDK evidence tests explicitly skip when that local archive does not exist; mocked tests remain portable.

## Additive protocol-2 HTTP contract

`GET /v1/approvals?sessionId=<exact UUID>` requires the broker's challenge-response proof (0.1.8; a bearer token before that, see the README section "Authentication"). Returns `protocolVersion`, `sessionId`, `status`, and at most one `approvals` row (the public source exposes the highest-precedence pending interaction). A valid task with none pending returns an empty list. An approval without complete correlated tool arguments/open-turn context is unavailable, not silently truncated or approved.

Each row contains `observationId`, opaque `requestId`, `sessionId`, `rendererId`, connection `generation`, `expiresAt` (30-second review lease), and exact JSON `context` (maximum 12,000 characters). Context includes application/provider/task/title/cwd, request/tool/call identity, full original arguments, reason/localized payload and turn/step/call sequence.

`POST /v1/approvals/respond` requires `application/json` and a proof over a fresh challenge that covers the method, the target and this exact body. Body is the returned row **unchanged**, plus `protocolVersion: "2"`, unique `commandId`, and explicit `decision: "allow" | "deny"`. Success is `status: "ok"` with exact `sessionId` and echoed `commandId`. Rejection is 409; unavailable/unconfirmed is 503; malformed/expired identity is 400. No response replay performs another SDK call. Broker must show the operation with all of its arguments and obtain explicit user confirmation; do not automatically retry an uncertain result. The Bridge shows an intent title plus the operation and every other argument (only the agent's `description` label is omitted); when that does not fit the Watch's 512-byte detail field in full, the approval is not offered on the Watch and is answered on the computer only.

The HTTP approval endpoints reject any browser Origin. Renderer access is exclusively over the existing `dsh-app://app` origin and the paired WebSocket, whose messages are sequenced, MAC'd frames since 0.1.8 (README section "Renderer pairing"). RPC replies are connection-generation/request/session checked; pending queue is bounded to the existing relay limit, with 2-second completion timeout. No cached approvals survive disconnect/replacement. Renderer checks pending object/callback identity, exact SessionBinding generation, full current context and expiry synchronously before consuming the prompt lock and calling `answer` once. Pending sources may be observed but are never retained/opened/focused by this adapter.

`status: "ok"` confirms that the exact existing Client pending-value SDK accepted the response; it does not claim that the privileged tool finished executing or that a separate live Desktop acceptance test occurred. UTF-8 and JSON-escaping byte size are also bounded to 12,000 for an observation envelope, leaving response-command space within the default 16-KiB request body. Changed context observed after ticket creation retires the old ticket, even if old text later reappears.

Current `focus/draft/clear/submit` `/v1/command` parsing and reply contract stay unchanged. No sibling Bridge source, broker/runtime, firmware, snapshot code, live profile, model configuration, installed SDK/dependencies, or live app is modified by this work. Release preparation is not installation or live acceptance.

## Completed offline gates

- Completely read isolated `AGENTS.md` and the companion `scripts/assert-isolated.mjs`; initial isolation guard exit 0.
- Initial approval + integration + isolation gate: **45 passed**, exit 0.
- Exact shipped-SDK + approval + integration + isolation gate: **49 passed**, exit 0.
- Release typecheck: exit **0**. The initial typecheck exposed the tool-result field spelling; it was corrected using `ToolResultMessage.toolCallId` before the successful check.
- One release build (`assert-isolated`, `tsc`, browser wrapper): exit **0**. No duplicate or concurrent build.
- Full companion suite after build: **114 passed / 14 files / 0 skipped / 0 failed**, exit **0**, including existing focus/draft/clear/submit/voice full-chain regressions, new renderer `apply` routing, withdrawal, stale/wrong-task/context/generation/duplicate/disconnect cases and exact shipped SDK lifecycle tests.
- `git diff --check -- integrations/dsh-companion`: exit **0**. Existing unrelated dirty changes were preserved.
- pnpm automatically reconciled this isolated package's independent local dependency tree on a run after optional peer metadata changed: **0 downloaded**, 25 local packages removed. No install command was issued; installed/live Desktop SDK, profile and sibling dependency/source trees were not touched. Subsequent build/tests used the existing Node binaries directly.

Owned changes in this turn: `src/{client,protocol,transport,server,index}.ts`, `package.json`; updated `test/{client-lifecycle,runtime-compatibility}.test.ts`; new `test/{pending-approval,approval-integration,approval-sdk-contract}.test.ts`, `test/fixtures/approval-fixture.ts`, and this evidence file. Generated `lib` files are isolated build output. No new sibling `approval-adapter.ts` was required; Bridge should consume the exported wire types and endpoints, not duplicate companion source.
