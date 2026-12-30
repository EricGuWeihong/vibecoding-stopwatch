# Windows USB Pairing Transport Repair Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the existing Windows `bridge:pair` USB flow complete reliably on COM11, then start Bridge and connect the Watch over BLE without modifying macOS transport behavior or firmware.

**Architecture:** Keep `NodeUsbPairingTransport` and all public pairing contracts. Add an injectable byte-port layer whose Windows implementation uses `serialport@13.0.0`; macOS/Linux retain the current `FileHandle` implementation. Move protocol probing before credential input, and bound open, write, drain, and response stages with sanitized diagnostics.

**Tech Stack:** Node.js 24 TypeScript, `serialport@13.0.0`, Node test runner, pnpm 11.22.0, existing Security2 and USB frame codecs.

## Global Constraints

- Keep `npm run bridge:pair -- --port COM11 --skip-wifi` unchanged.
- Keep BLE Helper limited to runtime BLE; do not modify macOS or Windows BLE Helper files for this repair.
- Keep macOS/Linux on the existing file-backed USB implementation.
- Keep Security2, USB framing, firmware, and authenticated acknowledgement contracts unchanged.
- Do not flash, erase, reset, or modify firmware.
- Preserve all pre-existing uncommitted files outside the exact task file lists.
- Never log usernames, codes, keys, certificates, session IDs, Wi-Fi credentials, or payload bytes.

---

### Task 1: Add an injectable platform byte-port layer

**Files:**
- Create: `bridge/src/pairing/usb-byte-port.ts`
- Create: `bridge/test/usb-byte-port.test.ts`
- Modify: `package.json`
- Modify: `pnpm-lock.yaml`

**Interfaces:**
- Produces: `UsbBytePort` with `onData`, `onError`, `onClose`, `write`, and `close`.
- Produces: `openUsbBytePort(path, options?)` with an injectable `platform`, `openWindowsPort`, and `openFile` for deterministic tests.
- Windows dependency: `serialport@13.0.0`.

- [ ] **Step 1: Write failing platform-routing and serial-configuration tests**

```ts
test("Windows USB uses the native serial backend with explicit safe options", async () => {
  const calls: unknown[] = [];
  const port = await openUsbBytePort("COM11", {
    platform: "win32",
    openWindowsPort: async (path, options) => {
      calls.push({ path, options });
      return fakePort();
    },
  });
  assert.deepEqual(calls, [{ path: "COM11", options: {
    baudRate: 115200, dataBits: 8, stopBits: 1, parity: "none",
    rtscts: false, xon: false, xoff: false, xany: false,
    dtr: false, rts: false,
  } }]);
  await port.close();
});

test("macOS keeps the existing file-backed USB path", async () => {
  let filePath = "";
  await openUsbBytePort("/dev/cu.usbmodem101", {
    platform: "darwin",
    openFile: async (path) => { filePath = path; return fakeFilePort(); },
    openWindowsPort: async () => { throw new Error("Windows backend used"); },
  });
  assert.equal(filePath, "/dev/cu.usbmodem101");
});
```

- [ ] **Step 2: Run the focused test and confirm RED**

Run: `node --test bridge/test/usb-byte-port.test.ts`

Expected: FAIL because `usb-byte-port.ts` does not exist.

- [ ] **Step 3: Add the pinned dependency**

Run: `corepack pnpm add serialport@13.0.0`

Expected: `package.json` and `pnpm-lock.yaml` include exactly `serialport: 13.0.0`.

- [ ] **Step 4: Implement the byte-port interface and platform routing**

```ts
export interface UsbBytePort {
  onData(handler: (chunk: Buffer) => void): void;
  onError(handler: (error: Error) => void): void;
  onClose(handler: () => void): void;
  write(data: Uint8Array, timeoutMs: number): Promise<void>;
  close(): Promise<void>;
}

export interface UsbBytePortOpenOptions {
  readonly platform?: NodeJS.Platform;
  readonly openWindowsPort?: WindowsPortOpener;
  readonly openFile?: FilePortOpener;
  readonly openTimeoutMs?: number;
}
```

The Windows opener dynamically imports `serialport`, constructs `SerialPort` with `autoOpen: false`, opens it with a bounded callback, applies `set({ dtr: false, rts: false })`, and implements write as `write` followed by `drain`, each with a bounded deadline. The file opener moves the current `FileHandle` and `ReadStream` behavior unchanged from `usb-transport.ts`.

- [ ] **Step 5: Run focused tests and confirm GREEN**

Run: `node --test bridge/test/usb-byte-port.test.ts`

Expected: all tests pass, including an explicit assertion that the Darwin path never calls the Windows opener.

- [ ] **Step 6: Commit Task 1 files only**

```powershell
git add package.json pnpm-lock.yaml bridge/src/pairing/usb-byte-port.ts bridge/test/usb-byte-port.test.ts
git commit -m "fix: add native Windows USB serial backend"
```

---

### Task 2: Make complete USB requests bounded and observable

**Files:**
- Modify: `bridge/src/pairing/usb-transport.ts`
- Create: `bridge/test/usb-transport.test.ts`

**Interfaces:**
- Consumes: `UsbBytePort` and `openUsbBytePort` from Task 1.
- Preserves: `PairingRequestTransport.request(endpoint, payload, timeoutMs?)` and `close()`.
- Produces test hook: `NodeUsbPairingTransport.open(path, { openPort? })` without changing production callers.

- [ ] **Step 1: Write failing request-lifecycle tests**

```ts
test("request timeout covers a blocked write and closes the port", async () => {
  const port = fakePort({ write: () => new Promise<void>(() => undefined) });
  const transport = await NodeUsbPairingTransport.open("COM11", {
    openPort: async () => port,
  });
  await assert.rejects(
    () => transport.request("proto-ver", Buffer.alloc(0), 100),
    /timed out at proto-ver/,
  );
  assert.equal(port.closeCalls, 1);
});

test("fragmented serial data resolves the matching request", async () => {
  const port = fakePort();
  const transport = await NodeUsbPairingTransport.open("COM11", {
    openPort: async () => port,
  });
  const response = transport.request("proto-ver", Buffer.alloc(0), 500);
  port.emitResponseInFragments("proto-ver", Buffer.from("ok"));
  assert.equal((await response).toString(), "ok");
});
```

Also cover serial error, close while pending, mismatched frame rejection, sequential-request enforcement, and idempotent close.

- [ ] **Step 2: Run the focused test and confirm RED**

Run: `node --test bridge/test/usb-transport.test.ts`

Expected: FAIL because transport injection and whole-operation timeout do not exist.

- [ ] **Step 3: Refactor transport onto `UsbBytePort`**

Replace direct `FileHandle` ownership with `UsbBytePort`. Register data/error/close handlers through the byte-port interface and retain the existing `PairingUsbFrameDecoder`, session ID, endpoint checks, and strict one-pending-request rule.

- [ ] **Step 4: Bound the complete request**

```ts
const operation = (async () => {
  await this.#port.write(frame, timeoutMs);
  return await response;
})();
return await withDeadline(operation, timeoutMs, `USB pairing request timed out at ${endpoint}`, () => {
  void this.close();
});
```

Ensure late write completion cannot resolve or reject a newer request, and ensure every timer is cleared exactly once.

- [ ] **Step 5: Run focused transport tests and confirm GREEN**

Run: `node --test bridge/test/usb-transport.test.ts bridge/test/pairing-usb-frame.test.ts`

Expected: all tests pass with no unhandled rejection warnings.

- [ ] **Step 6: Commit Task 2 files only**

```powershell
git add bridge/src/pairing/usb-transport.ts bridge/test/usb-transport.test.ts
git commit -m "fix: bound Windows USB pairing requests"
```

---

### Task 3: Probe USB before consuming credentials

**Files:**
- Modify: `bridge/src/pairing/pair-watch.ts`
- Modify: `bridge/src/pairing/pair-cli.ts`
- Modify: `bridge/test/pair-watch.test.ts`
- Modify: `bridge/test/pairing-cli.test.ts`

**Interfaces:**
- Produces: `probeWatch(transport): Promise<PairingDeviceInfo>`.
- Produces: `pairAuthenticatedWatch(transport, device, options): Promise<PairWatchResult>`.
- Preserves: `pairWatch(transport, options)` as the composed compatibility entry point.

- [ ] **Step 1: Write failing stage-order tests**

```ts
test("CLI verifies USB protocol before asking for credentials", async () => {
  const events: string[] = [];
  await pairingCliTest.runPairingFlow({
    openTransport: async () => { events.push("open"); return fakeTransport(); },
    probeWatch: async () => { events.push("probe"); return fakeDevice(); },
    promptSetup: async () => { events.push("prompt"); return fakeCredentials(); },
    pairAuthenticatedWatch: async () => fakePairResult(),
    writeRuntime: false,
  });
  assert.deepEqual(events, ["open", "probe", "prompt"]);
});
```

Add assertions that probe failure never calls the prompt and that stage diagnostics contain no credentials or payload data.

- [ ] **Step 2: Run focused tests and confirm RED**

Run: `node --test bridge/test/pair-watch.test.ts bridge/test/pairing-cli.test.ts`

Expected: FAIL because the split probe/authenticated APIs and injected flow do not exist.

- [ ] **Step 3: Split protocol probe from authenticated pairing**

Move only the existing `proto-ver` request and strict `parseDeviceInfo` call into `probeWatch`. Move the existing Security2 and `vibe-config` sequence into `pairAuthenticatedWatch`. Keep `pairWatch` as:

```ts
export async function pairWatch(transport, options) {
  const device = await probeWatch(transport);
  return pairAuthenticatedWatch(transport, device, options);
}
```

- [ ] **Step 4: Reorder CLI and add sanitized stages**

Open the transport and call `probeWatch` before `promptSetup`. Emit only the approved stage messages. Keep the port open across prompt and authenticated pairing, and always close it in `finally`.

- [ ] **Step 5: Run focused tests and confirm GREEN**

Run: `node --test bridge/test/pair-watch.test.ts bridge/test/pairing-cli.test.ts bridge/test/usb-transport.test.ts`

Expected: all tests pass and probe failure does not request a one-time code.

- [ ] **Step 6: Commit Task 3 files only**

```powershell
git add bridge/src/pairing/pair-watch.ts bridge/src/pairing/pair-cli.ts bridge/test/pair-watch.test.ts bridge/test/pairing-cli.test.ts
git commit -m "fix: verify USB before pairing prompt"
```

---

### Task 4: Regression verification and real-device acceptance

**Files:**
- Modify only if evidence requires: `bridge/README.md`
- Evidence only, no firmware files.

**Interfaces:**
- Consumes all production interfaces from Tasks 1-3.
- Produces current-user `devices.json` and `runtime.json` only after authenticated Watch acknowledgement.

- [ ] **Step 1: Run the complete automated suite**

Run: `corepack pnpm test`

Expected: zero failures and no unhandled rejection warnings.

- [ ] **Step 2: Verify the untouched macOS routing contract**

Run: `node --test bridge/test/usb-byte-port.test.ts bridge/test/macos-ble-helper-source.test.ts`

Expected: Darwin selects only the file-backed USB opener; existing macOS BLE Helper source tests pass.

- [ ] **Step 3: Verify COM identity without opening it**

Run: `Get-CimInstance Win32_SerialPort | Where-Object PNPDeviceID -Match 'VID_303A&PID_1001'`

Expected: exactly one device, `COM11`, matching the StopWatch VID/PID.

- [ ] **Step 4: Prove protocol reachability before requesting credentials**

Run: `corepack pnpm run bridge:pair -- --port COM11 --skip-wifi`

Expected before any prompt: `Watch USB transport ready` and `Watch protocol verified`; no reset, disappearing COM port, or timeout.

- [ ] **Step 5: Complete live Security2 pairing**

Enter a fresh Watch username and hidden six-digit code in the PTY.

Expected: authenticated acknowledgement, `Paired stopwatch-020000000001`, and creation of `%LOCALAPPDATA%\VibeCoding\devices.json` plus `runtime.json`. Do not print either file's secrets.

- [ ] **Step 6: Run Doctor and verify core readiness**

Run: `corepack pnpm run bridge:doctor -- --json`

Expected: `bridgeReady: true`; Node, platform, runtime, Watch, and BLE are `ready`. Voice and Claude Hook may remain `missing`.

- [ ] **Step 7: Start Bridge and verify BLE**

Run: `corepack pnpm run bridge:start`

Expected: one Bridge process, Helper emits `scanning` then `ready`, Watch shows BLE connected, and an authenticated Snapshot request receives a response without disconnect or duplicate command execution.

- [ ] **Step 8: Commit documentation only if it changed**

```powershell
git add bridge/README.md
git commit -m "docs: document Windows USB pairing backend"
```
