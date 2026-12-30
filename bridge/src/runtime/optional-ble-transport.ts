import { expectedBleDeviceName } from "../transport/ble-contract.ts";
import { NativeBleTransportAdapter } from "../transport/native-ble-adapter.ts";
import type { TransportAdapter, TransportFrameHandler, TransportSendOptions } from "../transport/transport-adapter.ts";
import type { WatchDeviceRegistry } from "./device-registry.ts";
import { logText } from "./log-text.ts";

export interface OptionalBleTransportOptions {
  readonly executable: string;
  readonly executableSha256: string | undefined;
  readonly registry: WatchDeviceRegistry;
  readonly open?: (options: {
    readonly executable: string;
    readonly executableSha256: string | undefined;
    readonly args: readonly string[];
  }) => Promise<NativeBleTransportAdapter>;
  readonly onDiagnostic?: (message: string) => void;
  /** Waits before each background retry after a failed open; the last value repeats. */
  readonly retryDelaysMs?: readonly number[];
}

/**
 * A Watch that boots after the Bridge, or is restarting, is not found within
 * the helper's scan window. Without a retry that run of the Bridge stayed
 * Wi-Fi only until it was restarted again.
 */
export const DEFAULT_BLE_RETRY_DELAYS_MS: readonly number[] = [5_000, 10_000, 20_000, 40_000, 60_000];
/** Once the backoff is at its ceiling, one failure line per this many attempts. */
const BLE_RETRY_REPORT_EVERY = 10;

export interface PendingBleRetryOptions {
  /** Opens the helper again; rejects with the reason when it cannot. */
  readonly reopen: () => Promise<TransportAdapter>;
  /** Waits before each retry; the last value repeats until success or close. */
  readonly delaysMs?: readonly number[];
  readonly onDiagnostic?: (message: string) => void;
}

/**
 * Deleting `ble-helper.json` was the only way to stop the helper from being
 * launched, which also discards its pinned executable hash. Off is explicit and
 * anything unrecognised stays on, so a typo cannot silently drop the fallback
 * link.
 */
export function bleTransportEnabled(env: Record<string, string | undefined>): boolean {
  const value = env.VIBECODING_BLE?.trim().toLowerCase();
  return !(value === "off" || value === "0" || value === "false");
}

/**
 * BLE is the fallback link for guest networks that block local TCP, so a helper
 * that will not launch must not take the Wi-Fi link down with it. macOS aborts
 * the helper outright when TCC attributes it to a responsible process with no
 * Bluetooth usage description, which previously left the Bridge unable to start
 * at all and the Watch stuck retrying.
 */
export async function openOptionalBleTransport(
  options: OptionalBleTransportOptions,
): Promise<NativeBleTransportAdapter | undefined> {
  const report = options.onDiagnostic ?? ((message: string) => process.stderr.write(`${message}\n`));
  const controller = options.registry.devices.find((device) => device.enabled && device.canControl);
  if (!controller) {
    report("VibeCoding BLE transport disabled: no enabled controller Watch. Wi-Fi is unaffected.");
    return undefined;
  }
  const open = options.open ?? ((request) => NativeBleTransportAdapter.open({
    executable: request.executable,
    executableSha256: request.executableSha256,
    args: [...request.args],
  }));
  try {
    return await open({
      executable: options.executable,
      executableSha256: options.executableSha256,
      args: [expectedBleDeviceName(controller.authKey)],
    });
  } catch (error) {
    // The message can quote text the helper process produced.
    const reason = logText(error instanceof Error ? error.message : "unknown error", 240);
    report(`VibeCoding BLE transport unavailable: ${reason}. Wi-Fi is unaffected; ` +
      "the Watch falls back to the Wi-Fi link.");
    return undefined;
  }
}

/**
 * The native helper reports ready only once it has found the Watch and
 * subscribed to its GATT service - up to 15 s of scanning plus discovery, and
 * `open` waits up to 20 s. Waiting for that before listening kept the Wi-Fi link
 * and the health file down for as long, so the Bridge now listens at once and
 * this transport joins when the helper is ready. Until then sends reject (a
 * doorbell is best effort, and no Watch can have polled over BLE yet) and frame
 * handlers registered here are attached as soon as the helper is up. A helper
 * that cannot be opened leaves it not ready - Wi-Fi only - and, when `retry` is
 * given, is opened again in the background with backoff until it succeeds or
 * this transport is closed. A late success is attached exactly like the first.
 */
export class PendingBleTransport implements TransportAdapter {
  readonly kind = "ble" as const;
  /**
   * True once the helper is ready; false when this was closed first, or when it
   * could not be opened and no retry was configured.
   */
  readonly opened: Promise<boolean>;
  #transport: TransportAdapter | undefined;
  #closed = false;
  #retryTimer: ReturnType<typeof setTimeout> | undefined;
  #wakeRetry: (() => void) | undefined;
  readonly #retry: PendingBleRetryOptions | undefined;
  readonly #frameHandlers = new Set<TransportFrameHandler>();
  readonly #linkLostHandlers = new Set<() => void>();

  constructor(opening: Promise<TransportAdapter | undefined>, retry?: PendingBleRetryOptions) {
    this.#retry = retry;
    this.opened = this.#open(opening).catch(() => false);
  }

  async #open(opening: Promise<TransportAdapter | undefined>): Promise<boolean> {
    const delays = this.#retry?.delaysMs?.length ? this.#retry.delaysMs : DEFAULT_BLE_RETRY_DELAYS_MS;
    const report = this.#retry?.onDiagnostic ?? ((message: string) => process.stderr.write(`${message}\n`));
    let attempt = opening;
    let failures = 0;
    for (;;) {
      let transport: TransportAdapter | undefined;
      let reason = "BLE helper did not open";
      try {
        transport = await attempt;
      } catch (error) {
        // The message can quote text the helper process produced.
        reason = logText(error instanceof Error ? error.message : "unknown error", 240);
      }
      if (transport) {
        if (this.#closed) { await transport.close(); return false; }
        this.#attach(transport);
        if (failures > 0) report(`VibeCoding BLE transport ready after ${failures + 1} attempts.`);
        return true;
      }
      if (!this.#retry || this.#closed) return false;
      failures += 1;
      const delayMs = delays[Math.min(failures, delays.length) - 1]!;
      // One line per failure while backing off, then one per BLE_RETRY_REPORT_EVERY
      // attempts at the ceiling, so a Watch left off does not flood the log.
      if (failures === 1) {
        report(`VibeCoding BLE transport unavailable: ${reason}. Wi-Fi is unaffected; ` +
          `retrying in the background every ${Math.round(delayMs / 1000)}-${Math.round(delays.at(-1)! / 1000)} s.`);
      } else if (failures <= delays.length || (failures - delays.length) % BLE_RETRY_REPORT_EVERY === 0) {
        report(`VibeCoding BLE transport retry ${failures - 1} failed: ${reason}; ` +
          `next in ${Math.round(delayMs / 1000)} s.`);
      }
      if (!await this.#sleep(delayMs)) return false;
      const retry = this.#retry;
      // A synchronous throw is one more failed attempt, not the end of retrying.
      attempt = Promise.resolve().then(() => retry.reopen());
    }
  }

  /** Resolves true after `ms`, or false as soon as this transport is closed. */
  #sleep(ms: number): Promise<boolean> {
    if (this.#closed) return Promise.resolve(false);
    return new Promise((resolve) => {
      this.#wakeRetry = () => { this.#wakeRetry = undefined; resolve(false); };
      this.#retryTimer = setTimeout(() => {
        this.#retryTimer = undefined;
        this.#wakeRetry = undefined;
        resolve(!this.#closed);
      }, ms);
      this.#retryTimer.unref?.();
    });
  }

  #attach(transport: TransportAdapter): void {
    transport.onFrame(async (frame) => {
      for (const handler of [...this.#frameHandlers]) await handler(frame.slice());
    });
    transport.onLinkLost?.(() => {
      for (const handler of [...this.#linkLostHandlers]) {
        try { handler(); } catch { /* notification only */ }
      }
    });
    this.#transport = transport;
  }

  get ready(): boolean { return this.#transport !== undefined && !this.#closed; }
  get maxFrameBytes(): number { return this.#transport?.maxFrameBytes ?? 20; }

  send(frame: Uint8Array, options?: TransportSendOptions): Promise<void> {
    if (this.#closed) return Promise.reject(new Error("Transport is closed"));
    if (!this.#transport) return Promise.reject(new Error("BLE transport is not ready"));
    return this.#transport.send(frame, options);
  }

  onFrame(handler: TransportFrameHandler): () => void {
    if (this.#closed) throw new Error("Transport is closed");
    this.#frameHandlers.add(handler);
    return () => { this.#frameHandlers.delete(handler); };
  }

  onLinkLost(handler: () => void): () => void {
    if (this.#closed) throw new Error("Transport is closed");
    this.#linkLostHandlers.add(handler);
    return () => { this.#linkLostHandlers.delete(handler); };
  }

  requestReconnect(reason: string): void {
    this.#transport?.requestReconnect?.(reason);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#retryTimer) clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
    this.#wakeRetry?.();
    this.#frameHandlers.clear();
    this.#linkLostHandlers.clear();
    const transport = this.#transport;
    this.#transport = undefined;
    // A helper still opening is closed by `opened` as soon as it arrives.
    await transport?.close();
  }
}

/**
 * `openOptionalBleTransport` without waiting for the helper: undefined (with the
 * same diagnostic) when no controller Watch is enabled, otherwise a transport
 * that becomes usable once the helper is ready, retrying a failed open in the
 * background until it succeeds or the transport is closed.
 */
export function startOptionalBleTransport(options: OptionalBleTransportOptions): PendingBleTransport | undefined {
  const report = options.onDiagnostic ?? ((message: string) => process.stderr.write(`${message}\n`));
  const controller = options.registry.devices.find((device) => device.enabled && device.canControl);
  if (!controller) {
    report("VibeCoding BLE transport disabled: no enabled controller Watch. Wi-Fi is unaffected.");
    return undefined;
  }
  const open = options.open ?? ((request) => NativeBleTransportAdapter.open({
    executable: request.executable,
    executableSha256: request.executableSha256,
    args: [...request.args],
  }));
  // async so a synchronous throw from `open` is a failed attempt, not the end of retrying.
  const reopen = async (): Promise<TransportAdapter> => await open({
    executable: options.executable,
    executableSha256: options.executableSha256,
    args: [expectedBleDeviceName(controller.authKey)],
  });
  return new PendingBleTransport(reopen(), {
    reopen,
    ...(options.retryDelaysMs ? { delaysMs: options.retryDelaysMs } : {}),
    onDiagnostic: report,
  });
}
