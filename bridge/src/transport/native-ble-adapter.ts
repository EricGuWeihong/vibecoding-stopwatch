import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

import { verifyBleHelperExecutable } from "../runtime/ble-helper-config.ts";
import type { TransportAdapter, TransportFrameHandler, TransportSendOptions } from "./transport-adapter.ts";

const MAX_CONTROL_LINE_BYTES = 4 * 1024;
const MAX_FRAME_BYTES = 512;
// Native helpers report readiness only after their Watch GATT session is usable.
const DEFAULT_READY_TIMEOUT_MS = 20_000;
const DEFAULT_WRITE_TIMEOUT_MS = 5_000;
const RESTART_DELAY_MS = 2_000;
/**
 * A helper that delivers no frame for this long is recycled. The Watch polls
 * every few seconds while it uses BLE, so silence this long means either the
 * Watch is away or on Wi-Fi (a restart costs nothing) or the WinRT link wedged
 * with the helper still running, which otherwise needs the helper killed by hand.
 */
const DEFAULT_IDLE_RECYCLE_MS = 180_000;

type HelperEvent =
  | { readonly event: "ready"; readonly maxFrameBytes: number }
  | { readonly event: "frame"; readonly data: string }
  | { readonly event: "write"; readonly id: number; readonly ok: boolean; readonly error?: string }
  | { readonly event: "error"; readonly message: string }
  | { readonly event: "disconnected" };

export interface NativeBleAdapterOptions {
  readonly executable: string;
  readonly executableSha256?: string;
  readonly args: readonly string[];
  readonly readyTimeoutMs?: number;
  readonly writeTimeoutMs?: number;
  readonly restartDelayMs?: number;
  /** Recycle a helper that has delivered no frame for this long; 0 disables. */
  readonly idleRecycleMs?: number;
  readonly spawnProcess?: (executable: string, args: readonly string[]) => ChildProcessWithoutNullStreams;
}

function safeText(value: unknown, name: string, maxLength = 240): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength || /[\x00\r\n]/u.test(value)) {
    throw new Error(`BLE helper emitted invalid ${name}`);
  }
  return value;
}

export function parseNativeBleHelperEvent(line: string): HelperEvent {
  if (Buffer.byteLength(line, "utf8") === 0 || Buffer.byteLength(line, "utf8") > MAX_CONTROL_LINE_BYTES) {
    throw new Error("BLE helper control line has an invalid size");
  }
  let value: unknown;
  try { value = JSON.parse(line); } catch { throw new Error("BLE helper emitted invalid JSON"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("BLE helper event must be an object");
  const candidate = value as Record<string, unknown>;
  if (candidate.event === "ready") {
    if (Object.keys(candidate).sort().join(",") !== "event,maxFrameBytes" ||
        !Number.isInteger(candidate.maxFrameBytes) || Number(candidate.maxFrameBytes) < 20 ||
        Number(candidate.maxFrameBytes) > MAX_FRAME_BYTES) throw new Error("BLE helper emitted invalid frame limit");
    return { event: "ready", maxFrameBytes: Number(candidate.maxFrameBytes) };
  }
  if (candidate.event === "frame") {
    if (Object.keys(candidate).sort().join(",") !== "data,event" || typeof candidate.data !== "string" ||
        candidate.data.length === 0 || candidate.data.length > 1024 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(candidate.data)) {
      throw new Error("BLE helper emitted invalid frame");
    }
    return { event: "frame", data: candidate.data };
  }
  if (candidate.event === "write") {
    if (!Number.isSafeInteger(candidate.id) || Number(candidate.id) <= 0 || typeof candidate.ok !== "boolean") {
      throw new Error("BLE helper emitted invalid write result");
    }
    const allowed = candidate.ok ? "event,id,ok" : "error,event,id,ok";
    if (Object.keys(candidate).sort().join(",") !== allowed) throw new Error("BLE helper write result has unexpected fields");
    return candidate.ok
      ? { event: "write", id: Number(candidate.id), ok: true }
      : { event: "write", id: Number(candidate.id), ok: false,
          error: safeText(candidate.error, "write error") };
  }
  if (candidate.event === "error") {
    if (Object.keys(candidate).sort().join(",") !== "event,message") throw new Error("BLE helper error has unexpected fields");
    return { event: "error", message: safeText(candidate.message, "error") };
  }
  if (candidate.event === "disconnected" && Object.keys(candidate).join(",") === "event") {
    return { event: "disconnected" };
  }
  throw new Error("BLE helper emitted an unsupported event");
}

interface PendingWrite {
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly bestEffort: boolean;
}

export class NativeBleTransportAdapter implements TransportAdapter {
  readonly kind = "ble" as const;
  #maxFrameBytes = 20;
  #process: ChildProcessWithoutNullStreams | null = null;
  #handlers = new Set<TransportFrameHandler>();
  #linkLostHandlers = new Set<() => void>();
  #pendingWrites = new Map<number, PendingWrite>();
  #nextWriteId = 1;
  #stdout = "";
  #closed = false;
  #failure: Error | null = null;
  #writeChain: Promise<void> = Promise.resolve();
  #restartTimer: ReturnType<typeof setTimeout> | null = null;
  #idleTimer: ReturnType<typeof setInterval> | null = null;
  #lastActivityAt = Date.now();
  readonly #writeTimeoutMs: number;
  readonly #options: NativeBleAdapterOptions;

  private constructor(options: NativeBleAdapterOptions) {
    this.#options = options;
    this.#writeTimeoutMs = options.writeTimeoutMs ?? DEFAULT_WRITE_TIMEOUT_MS;
  }

  static async open(options: NativeBleAdapterOptions): Promise<NativeBleTransportAdapter> {
    if (!options.executable || /[\x00\r\n]/u.test(options.executable) ||
        options.args.some((arg) => /[\x00\r\n]/u.test(arg))) throw new Error("Invalid BLE helper command");
    const adapter = new NativeBleTransportAdapter(options);
    try { await adapter.#launch(); } catch (error) { await adapter.close(); throw error; }
    adapter.#startIdleWatchdog();
    return adapter;
  }

  #startIdleWatchdog(): void {
    const idleMs = this.#options.idleRecycleMs ?? DEFAULT_IDLE_RECYCLE_MS;
    if (!(idleMs > 0)) return;
    this.#idleTimer = setInterval(() => {
      if (this.#closed || !this.#process || this.#restartTimer) return;
      if (Date.now() - this.#lastActivityAt < idleMs) return;
      this.#lastActivityAt = Date.now();
      this.requestReconnect(`no frame from the Watch for ${Math.round(idleMs / 1000)}s`);
    }, Math.max(10, Math.min(30_000, Math.floor(idleMs / 4))));
    this.#idleTimer.unref?.();
  }

  async #launch(): Promise<void> {
    const options = this.#options;
    if (!options.spawnProcess && options.executableSha256) {
      // Re-check immediately before every initial launch and supervised restart.
      await verifyBleHelperExecutable(options.executable, options.executableSha256);
    }
    const child = options.spawnProcess?.(options.executable, options.args) ??
      spawn(options.executable, [...options.args], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.#process = child;
    const readiness = { seen: false };
    let readyResolve!: () => void;
    let readyReject!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
    const timer = setTimeout(() => this.#childFailed(
      child,
      new Error("BLE helper readiness timed out"),
      readyReject,
    ), options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.#receiveStdout(child, chunk, readyResolve, readyReject, readiness));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", () => undefined);
    child.once("error", (error) => this.#childFailed(child, error, readyReject));
    // "close", not "exit": "exit" can arrive before the helper's last stdout
    // lines are read, and a write it acknowledged just before exiting would
    // then be reported as failed and retried by the Watch.
    child.once("close", (code, signal) => {
      const error = new Error(`BLE helper exited (${code ?? signal ?? "unknown"})`);
      this.#childFailed(child, error, readyReject);
    });
    // Checked again now that the process exists, with its listeners already
    // attached. A file replaced around the launch is noticed here and the
    // helper is stopped before readiness is accepted. See
    // verifyBleHelperExecutable for what this cannot catch.
    const recheck = !options.spawnProcess && options.executableSha256
      ? verifyBleHelperExecutable(options.executable, options.executableSha256)
      : Promise.resolve();
    recheck.catch((error: unknown) => this.#childFailed(child,
      error instanceof Error ? error : new Error("BLE helper executable changed during launch"), readyReject));
    try {
      await ready;
      await recheck;
      if (this.#process !== child) throw new Error("BLE helper was replaced before readiness");
      this.#failure = null;
      this.#lastActivityAt = Date.now();
    } finally { clearTimeout(timer); }
  }

  get maxFrameBytes(): number { return this.#maxFrameBytes; }

  send(frame: Uint8Array, options: TransportSendOptions = {}): Promise<void> {
    const operation = this.#writeChain.then(() => this.#sendOne(frame, options.bestEffort === true));
    this.#writeChain = operation.catch(() => undefined);
    return operation;
  }

  onFrame(handler: TransportFrameHandler): () => void {
    if (this.#closed) throw new Error("Transport is closed");
    this.#handlers.add(handler);
    return () => this.#handlers.delete(handler);
  }

  onLinkLost(handler: () => void): () => void {
    if (this.#closed) throw new Error("Transport is closed");
    this.#linkLostHandlers.add(handler);
    return () => this.#linkLostHandlers.delete(handler);
  }

  requestReconnect(reason: string): void {
    if (this.#closed) return;
    const boundedReason = reason.replace(/[\x00\r\n]/gu, " ").slice(0, 240) || "recovery requested";
    this.#invalidateCurrentHelper(new Error(`BLE helper reconnect requested: ${boundedReason}`));
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#idleTimer) clearInterval(this.#idleTimer);
    this.#idleTimer = null;
    if (this.#restartTimer) clearTimeout(this.#restartTimer);
    this.#restartTimer = null;
    const child = this.#process;
    this.#process = null;
    this.#fail(new Error("BLE transport closed"));
    this.#handlers.clear();
    this.#linkLostHandlers.clear();
    if (child && child.exitCode === null && child.signalCode === null) {
      child.stdin.end();
      child.kill("SIGTERM");
    }
  }

  async #sendOne(frame: Uint8Array, bestEffort: boolean): Promise<void> {
    if (this.#closed) throw new Error("Transport is closed");
    if (this.#failure) throw this.#failure;
    const child = this.#process;
    if (!child) throw new Error("Transport is closed");
    if (frame.byteLength === 0 || frame.byteLength > this.#maxFrameBytes) throw new Error("Frame exceeds transport limit");
    const id = this.#nextWriteId++;
    if (!Number.isSafeInteger(id)) throw new Error("BLE helper write id exhausted");
    const result = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pendingWrites.delete(id);
        const error = new Error("BLE helper write timed out");
        reject(error);
        this.#invalidateCurrentHelper(error);
      }, this.#writeTimeoutMs);
      this.#pendingWrites.set(id, { resolve, reject, timer, bestEffort });
    });
    // The helper can fail while this write still waits for the pipe to drain.
    // The rejection must not count as unhandled in that window, and a helper
    // that has died will never drain, so the wait also ends with the write.
    result.catch(() => undefined);
    const line = `${JSON.stringify({ command: "write", id, data: Buffer.from(frame).toString("base64") })}\n`;
    if (!child.stdin.write(line, "utf8")) {
      let cleanup = () => {};
      const drained = new Promise<void>((resolve, reject) => {
        const onDrain = () => { cleanup(); resolve(); };
        const onError = (error: Error) => { cleanup(); reject(error); };
        cleanup = () => {
          child.stdin.off("drain", onDrain);
          child.stdin.off("error", onError);
        };
        child.stdin.once("drain", onDrain);
        child.stdin.once("error", onError);
      });
      try { await Promise.race([drained, result]); } finally { cleanup(); }
    }
    return result;
  }

  #receiveStdout(child: ChildProcessWithoutNullStreams, chunk: string,
                 readyResolve: () => void, readyReject: (error: Error) => void,
                 readiness: { seen: boolean }): void {
    this.#stdout += chunk;
    if (Buffer.byteLength(this.#stdout, "utf8") > MAX_CONTROL_LINE_BYTES * 2) {
      const error = new Error("BLE helper stdout buffer exceeded its limit");
      this.#childFailed(child, error, readyReject); return;
    }
    for (;;) {
      const newline = this.#stdout.indexOf("\n");
      if (newline < 0) return;
      const line = this.#stdout.slice(0, newline);
      this.#stdout = this.#stdout.slice(newline + 1);
      if (!line) continue;
      let event: HelperEvent;
      try { event = parseNativeBleHelperEvent(line); } catch (error) {
        const failure = error instanceof Error ? error : new Error("Invalid BLE helper event");
        this.#childFailed(child, failure, readyReject); return;
      }
      if (event.event === "ready") {
        if (readiness.seen) {
          if (event.maxFrameBytes === this.#maxFrameBytes) continue;
          if (this.#maxFrameBytes === 20 && event.maxFrameBytes > this.#maxFrameBytes) {
            this.#maxFrameBytes = event.maxFrameBytes;
            continue;
          }
          this.#childFailed(child, new Error("BLE helper emitted conflicting readiness"), readyReject); return;
        }
        readiness.seen = true;
        this.#maxFrameBytes = event.maxFrameBytes;
        readyResolve();
      }
      else if (event.event === "frame") {
        this.#lastActivityAt = Date.now();
        const frame = Buffer.from(event.data, "base64");
        if (frame.byteLength === 0 || frame.byteLength > this.#maxFrameBytes) {
          this.#childFailed(child, new Error("BLE helper frame exceeds negotiated limit"), readyReject); return;
        }
        void this.#deliver(frame).catch((error) => this.#invalidateCurrentHelper(
          error instanceof Error ? error : new Error("BLE frame handler failed")));
      } else if (event.event === "write") {
        const pending = this.#pendingWrites.get(event.id);
        if (!pending) { this.#childFailed(child, new Error("BLE helper returned an unknown write id"), readyReject); return; }
        this.#pendingWrites.delete(event.id); clearTimeout(pending.timer);
        if (event.ok) pending.resolve();
        else {
          const error = new Error(event.error);
          pending.reject(error);
          // WinRT GATT protocol failures leave the helper nominally connected,
          // but the next request may never produce a first Voice chunk. Recycle
          // immediately instead of waiting 15 seconds for the cloud session to
          // discover the stale link.
          if (/^gatt-/iu.test(event.error) && !pending.bestEffort) {
            this.#invalidateCurrentHelper(error);
            return;
          }
        }
      } else if (event.event === "error") {
        this.#childFailed(child, new Error(`BLE helper: ${event.message}`), readyReject);
      } else this.#childFailed(child, new Error("BLE peripheral disconnected"), readyReject);
    }
  }

  async #deliver(frame: Uint8Array): Promise<void> {
    for (const handler of this.#handlers) await handler(frame.slice());
  }

  #fail(error: Error): void {
    this.#failure ??= error;
    for (const pending of this.#pendingWrites.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.#pendingWrites.clear();
  }

  #childFailed(child: ChildProcessWithoutNullStreams, error: Error,
               readyReject: (error: Error) => void): void {
    readyReject(error);
    if (this.#process !== child) return;
    this.#process = null;
    this.#stdout = "";
    this.#maxFrameBytes = 20;
    this.#fail(error);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    for (const handler of this.#linkLostHandlers) {
      try { handler(); } catch { /* notification only */ }
    }
    this.#scheduleRestart();
  }

  #invalidateCurrentHelper(error: Error): void {
    const child = this.#process;
    if (!child) { this.#fail(error); this.#scheduleRestart(); return; }
    this.#childFailed(child, error, () => undefined);
  }

  #scheduleRestart(): void {
    if (this.#closed || this.#restartTimer) return;
    this.#restartTimer = setTimeout(() => {
      this.#restartTimer = null;
      if (this.#closed) return;
      void this.#launch().catch((launchError) => {
        this.#fail(launchError instanceof Error ? launchError : new Error("BLE helper restart failed"));
        this.#scheduleRestart();
      });
    }, this.#options.restartDelayMs ?? RESTART_DELAY_MS);
  }
}
