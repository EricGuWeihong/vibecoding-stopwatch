# Watch ↔ Bridge protocol security

This document describes how the Watch and the Bridge authenticate each other,
what protects their messages on each transport, and what is deliberately left
out. It reflects envelope protocol **2.0.0**, BLE protocol **2**, and
maintenance protocol **vibecoding-maintenance/2**.

Implementation map:

| Concern | Bridge (Node) | Firmware (ESP-IDF) |
|---|---|---|
| Key derivation | `bridge/src/protocol/key-derivation.ts` | `watch_bridge_kdf.{h,cpp}` |
| Envelope | `bridge/src/protocol/bridge-envelope.ts` | `watch_bridge_envelope.{h,cpp}` |
| Envelope sessions, freshness, mutation ledger | `bridge/src/service/watch-exchange-service.ts` | `watch_bridge_receiver.cpp` |
| BLE link handshake | `bridge/src/transport/ble-session.ts` | `watch_bridge_ble_session.{h,cpp}` |
| BLE record layer | `bridge/src/transport/ble-secure-record.ts` | `watch_bridge_ble_record.{h,cpp}` |
| BLE link state | `bridge/src/transport/ble-watch-server.ts` | `watch_bridge_ble.cpp` |
| Advertised name | `bridge/src/transport/ble-contract.ts` | `watch_bridge_ble_session.cpp` |

## 1. Trust root

USB pairing (ESP-IDF protocomm Security2, SRP6a with a six-digit one-time code
shown on the Watch) delivers three things to the Watch over the authenticated
USB session: a random 32-byte pairing key (`authKey`), the Bridge's self-signed
CA certificate, and a session id. The Bridge keeps the same key in its device
registry. Everything below is derived from that key; nothing in this document
changes it, so an already-paired Watch stays paired across the upgrade.

The pairing window is 180 seconds. Each client proof (Security2 `command1`)
tests exactly one guess of the code, and ESP-IDF's Security2 does not limit
them: a failed proof leaves the session ready for the next one. So the firmware
counts failed requests to the session endpoint: after **three** the window
closes and the Watch shows "Too many wrong codes". A new code requires the
wearer to open a new window. (A cap on the total number of session requests
closes the window as well, so abandoning handshakes is not a way around the
count.)

## 2. One key per purpose

The pairing key itself never authenticates or encrypts anything. Each use takes
its own HKDF-SHA256 output (RFC 5869, empty salt, the label as `info`, 32
bytes):

| Label | Used as |
|---|---|
| `vibecoding/v2/envelope-mac` | HMAC-SHA256 key for envelopes |
| `vibecoding/v2/ble-handshake` | Authentication key and HKDF salt of the BLE link handshake |
| `vibecoding/v2/ble-adv-name` | Source of the advertised BLE name |
| `vibecoding/v2/maintenance-aead` | AES-256-GCM key for the USB Wi-Fi maintenance payload |

Before this, the same 32 bytes were an HMAC key (envelopes), the input of an
ad-hoc HMAC derivation (BLE), and an AES-GCM key (maintenance). The labels are
wire contract: both sides are tested against the same vectors.

## 3. Envelopes

Every application message is a JSON envelope:

```
protocolVersion, messageType, requestId, sessionId, [sessionNonce],
sequence, leaseEpoch, timestamp, payloadLength, payload, authTag
```

`authTag` is HMAC-SHA256 under the envelope key over these lines joined by
`\n`:

```
protocolVersion
messageType
requestId
sessionId
sessionNonce        (an empty line when the envelope has none)
sequence
leaseEpoch
timestamp
payloadLength
canonical JSON of payload
```

`sessionNonce` is always a line of the signed text, so the binding cannot be
added to or stripped from an envelope in transit.

### 3.1 Sessions

Replay protection used to be "sequence numbers must increase", remembered only
in the memory of the Bridge process, and the timestamp only had to parse. A
restarted Bridge therefore accepted any envelope it was shown, however old.

Now every request except `hello` must belong to a session that the *current*
Bridge process issued:

```
Watch                                        Bridge
  hello {watchNonce}                 ─────▶  new session: random 16-byte nonce,
                                             pinned to this envelope's leaseEpoch
  ◀─────  hello.ack {watchNonce, sessionNonce, bridgeTime, maxClockSkewSeconds}
  request [sessionNonce = N]         ─────▶  N must be the open session's nonce
  ◀─────  response [sessionNonce = N]
```

* The session nonce is random per `hello` and exists only in Bridge memory. An
  envelope captured in an earlier session, or before a restart, names a nonce
  the Bridge no longer holds and never reaches a handler.
* `hello.ack` echoes `watchNonce` inside its signed payload. The Watch accepts a
  session only as the answer to the `hello` it just sent, so a recorded
  `hello.ack` is useless.
* A replayed `hello` does give its replayer a `hello.ack` – and a session it
  cannot use, because every later envelope must carry that nonce under a tag
  that needs the key. Within one Bridge process the in-memory guard also
  refuses the same `hello` twice.
* A session is pinned to the Watch transport lease (`leaseEpoch`, a counter the
  Watch persists and increments on every boot and every Wi-Fi/BLE switch). The
  Watch opens a new session for each lease.
* Within a session, sequences must strictly increase in both directions.

The Bridge checks a request in this order: tag, then replay (lease epoch and
sequence against what this process has already accepted for that Watch), then
session, then freshness. Replay comes before session on purpose. Everything
after the replay check answers with something signed, and a request the
process has already seen – and possibly executed – must get nothing signed at
all, least of all a statement that it was not executed.

When a request is authentic and new but belongs to no open session, the Bridge
answers with a signed, unbound
`error {code: "session_required", request: <authTag of the refused request>}`.
The Watch accepts that answer only if `request` is the tag of the envelope it
just sent. It then knows that exact request was **not executed**, opens a new
session and sends the request again once, with a new stamp and a new id. This
is the only automatic retry of a mutating command, and it is safe for exactly
that reason.

Two things this rests on:

* **The lease epoch really advances.** Request ids embed the lease epoch and
  the sequence, and the Bridge's replay check compares the same pair, so both
  assume no two boots share an epoch. The firmware hands out a lease only after
  the incremented epoch has been committed to NVS; if the read, the write or
  the commit fails there is no lease and the transport stays closed, rather
  than a lease whose number will be issued again after the next reset.
* **The answer names the request.** Binding `session_required` to the request's
  tag, not just its id, means that even a reused id could not make a refusal of
  one request pass for a refusal of another.

All commands pass through these checks, including `desktop.session.focus`,
which the command router exempts from the controller-lease check.

### 3.2 Freshness without trusting the Watch clock

The Watch may never have had its clock set (it has no network time on BLE). So
freshness is not based on the Watch RTC:

* `hello.ack` carries the Bridge clock (`bridgeTime`, seconds since the epoch).
* For the rest of the session the Watch stamps envelopes with
  `bridgeTime + (monotonic time since hello.ack)`.
* The Bridge requires every in-session envelope timestamp to be within
  **±5 minutes** of its own clock.
* Envelopes that act – every `command`, and `voice.submit` – and the
  `createdAt` of every command are held to **±30 seconds** instead (§3.5).
* `hello` itself is exempt: it carries whatever the Watch clock says, and its
  freshness comes from the nonce exchange.

An envelope outside the window ends the session (`session_required`), which
makes the Watch re-synchronise with a new `hello`. This covers a Bridge whose
clock was changed, and the monotonic counter wrapping after 49 days.

The Watch does not check response timestamps. A response is accepted only for
the request id just sent, in the current session, with an increasing sequence.
`hello.ack` and `session_required` are exempt from the sequence check – their
freshness comes from the nonce echo and from naming the request just sent –
and `hello.ack` starts the sequence baseline of its session. That is what lets a
Watch recover when a restarted Bridge counts from below the previous one.

### 3.3 Mutation ledger

The Bridge remembers executed mutating commands by `commandId`, so a retry
returns the first result instead of executing twice. The ledger is bounded
(4,096 entries) and used to fail closed forever once full. An entry is now
dropped once the command it describes could no longer pass the freshness check
(two windows plus a margin after it was recorded): at that point a retry would
be refused on its `createdAt` anyway, so forgetting the entry cannot make an
old command executable again. The ledger still fails closed if that many
mutations arrive within one window.

### 3.4 Old firmware

Firmware older than 2.0.0 signs with the raw pairing key and sends
`protocolVersion: "1.0.0"`. The Bridge rejects it by version before any key is
used and reports `unsupported_version` with the instruction to update the Watch
firmware. Old and new versions do not interoperate; firmware and Bridge are
upgraded together and the pairing survives.

### 3.5 Withheld requests

Whoever relays the link can hold one request back. On BLE that is anyone who
can sit between the helper and the Watch: the helper only moves bytes. The
attack found in review:

1. The relay withholds a record carrying, say, an approval.
2. The Watch times out after 10–15 seconds, shows the action as failed, and
   reconnects. The relay does not forward the new link handshake, so the Bridge
   still considers the old link established.
3. The relay delivers the withheld record. Record counter, session nonce,
   sequence and tag are all valid – it *is* the newest thing the Bridge has
   seen – and under the general five-minute window it was executed up to five
   minutes after the wearer had been told it failed.

Nothing cryptographic distinguishes that record from an honest one; only its
age does. Three measures bound the damage:

* **A 30-second window for anything that acts.** A `command` or `voice.submit`
  older than that is answered `session_required`; an honest Watch
  re-synchronises with `hello` and sends the action again with a new stamp, so
  clock drift costs a round trip, never the action. Thirty seconds, not less,
  because the Watch clock trails the Bridge by the transit time of `hello.ack`,
  stamps are truncated to a second, and a congested BLE link can take several
  seconds to carry one request.
* **Each action can take effect once per object.** An approval decision is
  accepted only while that approval request is pending. A dictation is
  delivered once per voice session. A delivered draft is consumed by its first
  Reset or Enter. So "the withheld one, then the wearer's second attempt" does
  not run twice, and within one session a withheld request that arrives after a
  newer one is refused by its lower sequence.
* **Reset and Enter are bound to one draft, briefly.** The command names the
  voice session whose draft was on the Watch screen, and the Bridge refuses it
  unless that is the draft currently delivered – a late follow-up cannot act
  on the next dictation into the same application. A delivered draft can be
  acted on from the Watch for two minutes: long enough to read the text back,
  short enough that an Enter cannot fire into a field the wearer has since
  turned to at the keyboard.

What remains is listed in §8.

## 4. BLE

The native helpers (Windows, macOS) find the Watch by advertised name and relay
bytes. They hold no keys. Link-layer pairing is not used. Everything below
happens above GATT, in the Bridge process and in the firmware.

### 4.1 Link handshake

A GATT connection is only a candidate. Right after connecting – and again
after every reconnect – the two sides run three messages over the fragment
layer:

```
Watch  ─▶ Bridge   "VCH2" 01 000000 | nonceW(16) | ephemeral X25519 public(32)
Bridge ─▶ Watch    "VCH2" 02 000000 | nonceB(16) | ephemeral X25519 public(32) | tagB(32)
Watch  ─▶ Bridge   "VCH2" 03 000000 | tagW(32)

K_hs   = HKDF(authKey, "vibecoding/v2/ble-handshake")
th     = SHA-256(watch-hello || bridge-hello without tagB)
dh     = X25519(own ephemeral secret, peer ephemeral public)
key(L) = HKDF-SHA256(ikm = dh, salt = K_hs, info = L || th)

tagB   = key("vibecoding/v2/ble/bridge-finished")
tagW   = key("vibecoding/v2/ble/watch-finished")
K_w→b  = key("vibecoding/v2/ble/watch-to-bridge")
K_b→w  = key("vibecoding/v2/ble/bridge-to-watch")
```

* **Mutual authentication.** Both tags need `K_hs`. A rogue central cannot
  produce `tagB`; a rogue peripheral advertising the Watch's name cannot
  produce `tagW`.
* **No replay.** `th` covers both nonces and both ephemeral keys, so no message
  of an earlier handshake fits a later one.
* **Per-link, per-direction keys.** Each connection gets two fresh record keys.
* **Forward secrecy.** The record keys depend on an ephemeral X25519 exchange.
  Someone who records BLE traffic and later obtains the pairing key (from the
  Bridge's registry file or from the Watch's flash) still cannot decrypt the
  recording. X25519 was chosen over P-256 because the keys are 32 bytes. A
  low-order peer key would force a shared secret anyone can compute; mbedTLS
  and OpenSSL reject the known ones, and independently of that both
  implementations check the result and refuse an all-zero shared secret
  themselves (firmware: `bleX25519`; Bridge: `sharedSecret`). The firmware's
  host fixture feeds all seven small-order encodings directly to the primitive.
  The curve arithmetic is already linked for TLS, so the whole
  BLE change - handshake, link state and record layer - added about 3 KB to
  the BLE firmware image. The run-time cost is two scalar multiplications on
  the Watch per connection; it has not been timed on hardware yet.

Until the handshake completes:

* neither side accepts or sends anything but handshake messages;
* reassembly is limited to 128 bytes on both sides, so an unauthenticated peer
  cannot make the Watch allocate a 64 KiB record buffer (it used to, on the
  first fragment);
* the Watch drops a connection that has not authenticated within 15 seconds,
  and immediately when a handshake fails, so a stranger cannot hold the single
  connection slot.

### 4.2 Record layer

```
0   "VCB2"
4   version (2)
5   direction (1 watch→bridge, 2 bridge→watch)
6   reserved (0, 0)
8   GCM nonce: four zero bytes, then the record counter (uint64, big-endian)
20  plaintext length (uint32, big-endian)
24  AES-256-GCM ciphertext, then the 16-byte tag; the 24-byte header is the AAD
```

The receiver requires the counter to increase. A record therefore opens at most
once on the link it was made for, and not at all on any other link. (Version 1
used one static key for both directions for the life of the pairing, with a
random nonce: a captured record could be decrypted repeatedly, forever.)

What the link carries is sensitive: Opus audio upward; recognised and refined
transcript text, task titles and approval details downward. All of it travels
inside these records.

### 4.3 Advertised name

The Watch advertises `VibeCoding-` plus the first three bytes of
`HKDF(authKey, "vibecoding/v2/ble-adv-name")` in upper-case hex. The Bridge
computes the same string and passes it to the helper. The name used to be the
last three bytes of the Wi-Fi MAC. Without a pairing the Watch uses the generic
name `VibeCoding`. The BLE address is already a fresh non-resolvable private
address on every boot.

The name is a discovery hint, not a credential: a device that copies it fails
the handshake.

## 5. Wi-Fi (HTTPS)

The Bridge serves `POST /v1/watch/exchange` over TLS 1.2+ with a certificate
that is both the server certificate and its own CA (P-256, generated once per
Bridge installation by the pairing CLI and reused for later pairings of the
same Bridge). The Watch pins exactly that certificate, received over the
authenticated USB session, and verifies the fixed name `localhost` instead of
the URL host so the Bridge can move between DHCP addresses. That is sound only
because the trust anchor is unique to one Bridge and its private key never
leaves that machine: no other party can present a certificate that chains to
it, whatever name it carries.

The envelope layer (§3) is the same on both transports, so a compromise of the
TLS layer alone still yields no accepted message.

Certificate validity dates are **not** checked on the Watch
(`CONFIG_MBEDTLS_HAVE_TIME_DATE` is off): the Watch clock is not trustworthy,
and the trust decision is the pin, not the date.

## 6. USB maintenance (Wi-Fi credentials)

`maint-wifi` carries new Wi-Fi credentials to an already-paired Watch. The
payload is AES-256-GCM under the maintenance key (§2), with the protocol name,
device id, session id and a fresh 16-byte challenge from the Watch as AAD. The
Watch only accepts it inside a window the wearer opened on the device.

## 7. Badge edit mode

The Badge app's edit mode (upstream M5Stack code) starts a Wi-Fi access point
and an HTTP server for uploading badge images. It was an open network.

* The access point is WPA2-PSK. The password is 8 characters from a 32-symbol
  alphabet (40 bits), generated for each session and shown on the Watch screen
  next to the SSID. It is never written to the serial log.
* The password is drawn with the radio running. The hardware RNG is documented
  as a true random source only while Wi-Fi or Bluetooth is enabled, and edit
  mode can be entered with neither. The firmware therefore draws once before
  reconfiguring Wi-Fi, starts the access point, draws again, folds the two
  draws together and applies the result as the password – before the web
  server starts and before anything is shown.
* At most two stations may join.
* Edit mode ends by itself after five minutes without an HTTP request.
* The HTTP API has no additional token. Joining the network already requires
  the on-screen password; a token would be read off the same screen and typed
  into the same phone. What WPA2 does not cover is a foreign web page, open in
  the browser of a phone that has joined, scripting requests to the Watch.
* Every API endpoint – the read-only `/badge/state` and `/badge/image` as
  well as upload, activate, delete and close – requires `Host` to be the
  Watch's own address, `192.168.4.1`. A page reached through DNS rebinding is
  same-origin with the Watch as far as the browser is concerned, but its
  requests carry the attacker's host name and are refused. Requests for the
  page itself under any other name are redirected to the address.
* State-changing requests are additionally refused when they carry an `Origin`
  other than the Watch's own address.
* The upload size limit and JPEG-only check are unchanged.

## 8. Known limitations

* **A stolen pairing key is a stolen identity.** Whoever holds `authKey` can
  impersonate either side from then on. Forward secrecy protects past BLE
  traffic, not future sessions. Pair again to rotate the key. The Bridge stores
  the key in the user's device registry file; the Watch stores it in NVS, and
  flash encryption is not enabled.
* **Denial of service over the radio is not prevented.** Anyone in range can
  connect to the Watch and occupy its one BLE connection for up to 15 seconds
  at a time, or jam it outright.
* **The advertised name is a stable pseudonym.** It no longer names the
  hardware and changes on re-pairing, but between pairings it is constant, so
  the Watch can be recognised by it.
* **A copied name can occupy the Bridge's helper.** The helper connects to
  whatever advertises the expected name. A device that copies the name fails
  the handshake and gets nothing, but the Bridge does not yet drop it and look
  again: the transport adapter reports no connection event to time a deadline
  from. The Watch side does enforce its deadline.
* **BLE on old firmware is simply not found.** Firmware before BLE protocol 2
  advertises the MAC-derived name, which the Bridge no longer searches for, so
  the symptom is "no Watch", not a version error. `legacyBleDeviceName()`
  exists so a diagnostic can check for it.
* **A withheld action can still land within 30 seconds.** A relay on the link
  can hold back a command or `voice.submit` and deliver it after the Watch has
  already shown it as failed (§3.5). The 30-second window bounds the delay, and
  the per-object rules mean it takes effect at most once and never on a newer
  approval or draft – but inside that window the wearer may see "failed" for
  an action that then happens. If the wearer changed their mind in those
  seconds (tapped Approve, saw it fail, would now reject), the withheld
  decision wins if it is delivered first. The Watch cannot tell an undelivered
  request from an unanswered one; closing this fully would need a
  confirmation round trip before every action takes effect. Reads and voice
  transfer keep the five-minute window: inside a session nothing can be
  replayed (sequences) or moved to another session (nonce), so there the
  window only bounds age.
* **Desktop follow-ups expire.** Reset and Enter from the Watch stop working
  two minutes after the text was delivered; after that the wearer uses the
  keyboard.
* **Wi-Fi forward secrecy is TLS's.** It depends on the negotiated cipher
  suite (ECDHE suites are enabled on both sides).
* **A replayed `hello` can interrupt a session.** After a Bridge restart, a
  captured `hello` is accepted once and replaces the Watch's session, which
  costs the Watch one extra `hello`. It needs an attacker already able to
  inject on the authenticated transport.
* **SRP guesses.** Three guesses per window against a six-digit code is a
  3-in-1,000,000 chance per window, each window opened by the wearer.
* **Serial console.** The firmware logs no key, password, pairing code,
  transcript text, host id or session id. It does log SSIDs it connects to.
