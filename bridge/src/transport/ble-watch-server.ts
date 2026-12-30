import { logText } from "../runtime/log-text.ts";
import {
  decodeBleSecureRecord,
  encodeBleSecureRecord,
  isLegacyBleSecureRecord,
} from "./ble-secure-record.ts";
import {
  bleHandshakeMessageKind,
  isBleHandshakeMessage,
  respondToBleWatchHello,
  type BleSessionKeys,
  type PendingBleSession,
} from "./ble-session.ts";
import { FragmentReassembler, decodeFragment, fragmentMessage } from "../protocol/fragment.ts";
import type { TransportAdapter } from "./transport-adapter.ts";
import type { WatchExchangeService } from "../service/watch-exchange-service.ts";
import { bleDoorbellFrame, vibeCodingBleContract } from "./ble-contract.ts";

export interface BleWatchServerOptions {
  readonly transport: TransportAdapter;
  readonly authKey: Uint8Array;
  readonly exchangeService: WatchExchangeService;
  readonly maxMessageBytes?: number;
  readonly onExchangeAuthenticated?: () => void;
  readonly onExchangeRejected?: () => void;
  /** How long an answered handshake may wait for the Watch to finish it. */
  readonly handshakeTimeoutMs?: number;
  readonly now?: () => number;
}

/**
 * The state of the one BLE link this server speaks on.
 *
 * `idle` and `answered` accept nothing but handshake messages, reassembled in a
 * buffer bounded to the handshake size. Only `established` holds record keys,
 * and those keys die with the link: a new watch-hello - which is what a Watch
 * sends after every reconnect - replaces the whole state.
 */
type BleLink =
  | { readonly stage: "idle" }
  | { readonly stage: "answered"; readonly pending: PendingBleSession; readonly answeredAtMs: number }
  | { readonly stage: "established"; readonly keys: BleSessionKeys; receiveCounter: bigint; sendCounter: bigint };

/**
 * An error message can quote what failed to parse, and here that is whatever
 * arrived over the radio. Control characters are replaced and the length is
 * capped so one message is always one bounded log line and cannot forge others.
 */
function logSafe(message: string): string {
  return logText(message, 240);
}

const LEGACY_FIRMWARE_HINT =
  "the Watch firmware predates BLE protocol 2 (link handshake); update the Watch firmware";

export class BleWatchServer {
  readonly #transport: TransportAdapter;
  readonly #authKey: Uint8Array;
  readonly #exchangeService: WatchExchangeService;
  readonly #onExchangeAuthenticated?: () => void;
  readonly #onExchangeRejected?: () => void;
  readonly #handshakeTimeoutMs: number;
  readonly #now: () => number;
  /** Used until the link is authenticated; cannot hold more than a handshake. */
  readonly #handshakeReassembler: FragmentReassembler;
  readonly #recordReassembler: FragmentReassembler;
  #link: BleLink = { stage: "idle" };
  /** A message refused at its first fragment; its remaining fragments are dropped quietly. */
  #refusedMessageId: number | null = null;
  #unsubscribe: (() => void) | null = null;
  #unsubscribeLinkLost: (() => void) | null = null;
  #nextMessageId = 1;
  #exchangeChain: Promise<void> = Promise.resolve();
  #closed = false;

  constructor(options: BleWatchServerOptions) {
    if (options.transport.kind !== "ble" && options.transport.kind !== "memory") {
      throw new Error("BLE Watch server requires a frame transport");
    }
    this.#transport = options.transport;
    this.#authKey = options.authKey.slice();
    this.#exchangeService = options.exchangeService;
    this.#onExchangeAuthenticated = options.onExchangeAuthenticated;
    this.#onExchangeRejected = options.onExchangeRejected;
    this.#handshakeTimeoutMs = options.handshakeTimeoutMs ?? vibeCodingBleContract.linkAuthenticationDeadlineMs;
    this.#now = options.now ?? Date.now;
    this.#handshakeReassembler = new FragmentReassembler(vibeCodingBleContract.maximumHandshakeBytes, 1);
    this.#recordReassembler = new FragmentReassembler(
      options.maxMessageBytes ?? vibeCodingBleContract.maximumRecordBytes, 1);
  }

  start(): void {
    if (this.#closed) throw new Error("BLE Watch server is closed");
    if (this.#unsubscribe) return;
    this.#unsubscribe = this.#transport.onFrame((frame) => {
      const operation = this.#exchangeChain.then(() => this.#receive(frame));
      // Report the current failure to the transport, but do not poison every
      // future frame after the native helper reconnects.
      this.#exchangeChain = operation.catch((error: unknown) => {
        // Swallowing this made a mismatched authKey or a rejected fragment look
        // exactly like a Bridge that never answered: the Watch timed out after
        // ten seconds with no trace on either side. Only the reason is written -
        // never the key, the frame, or any transcript text.
        process.stderr.write(`VibeCoding BLE exchange failed: ${
          error instanceof Error ? logSafe(error.message) : "unknown error"}\n`);
      });
      // Hand back the settled chain, never the rejecting operation.
      //
      // The transport treats a failed frame handler as a broken helper and tears
      // the process down, so returning `operation` turned every protocol-level
      // error into a dropped BLE link - and a dropped link abandons the message
      // in flight, which produces the next protocol error on reconnect. That
      // loop disconnected the Watch every few seconds and no voice chunk ever
      // survived long enough to upload. The chain still awaits this exchange, so
      // back-pressure is unchanged; only the failure stops propagating.
      return this.#exchangeChain;
    });
    // Whatever the doorbell learnt about the Watch belonged to the old link.
    this.#unsubscribeLinkLost = this.#transport.onLinkLost?.(() => this.#exchangeService.forgetDoorbellWatches()) ?? null;
  }

  /**
   * Writes the doorbell after any exchange in progress has sent its last
   * fragment, so it never lands between the fragments of a response. Resolves
   * false instead of throwing: a lost doorbell only delays the Watch's poll.
   * Resolves null without writing when `stillNeeded` says, once the link is
   * free, that the Watch has meanwhile polled the change on its own.
   */
  ringDoorbell(stillNeeded?: () => boolean): Promise<boolean | null> {
    if (this.#closed || !this.#unsubscribe) return Promise.resolve(false);
    const operation = this.#exchangeChain.then(async (): Promise<boolean | null> => {
      if (this.#closed) return false;
      if (stillNeeded && !stillNeeded()) return null;
      try {
        await this.#transport.send(bleDoorbellFrame(), { bestEffort: true });
        return true;
      } catch {
        return false;
      }
    });
    this.#exchangeChain = operation.then(() => undefined);
    return operation;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#unsubscribe?.(); this.#unsubscribe = null;
    this.#unsubscribeLinkLost?.(); this.#unsubscribeLinkLost = null;
    this.#clearReassembly();
    this.#link = { stage: "idle" };
    await this.#exchangeChain.catch(() => undefined);
    await this.#transport.close();
  }

  #clearReassembly(): void {
    this.#handshakeReassembler.clear();
    this.#recordReassembler.clear();
  }

  async #send(message: Uint8Array): Promise<void> {
    const messageId = this.#nextMessageId++;
    if (!Number.isSafeInteger(messageId)) throw new Error("BLE response message id exhausted");
    for (const frame of fragmentMessage(messageId, message, this.#transport.maxFrameBytes)) {
      await this.#transport.send(frame);
    }
  }

  async #receive(frame: Uint8Array): Promise<void> {
    try {
      if (this.#closed) return;
      // A start fragment begins a brand-new message, so anything still pending
      // was abandoned - the link dropped mid-upload, or the Watch gave up on the
      // exchange. The reassembler outlives the native helper, so without this a
      // single interrupted message stayed pending forever and every later
      // message hit the one-message limit with "Too many fragmented messages are
      // pending". The Watch sends one message at a time with a fresh random id,
      // so discarding the remains of the previous one is always correct here.
      const fragment = decodeFragment(frame);
      if (fragment.header.start) {
        this.#clearReassembly();
        this.#refusedMessageId = null;
      } else if (fragment.header.messageId === this.#refusedMessageId) {
        return;
      }
      // Until the peer has proved it holds the pairing key it gets a buffer the
      // size of a handshake message and no more: an unauthenticated peer cannot
      // make the Bridge collect 64 KiB on its behalf.
      const established = this.#link.stage === "established";
      if (!established && fragment.header.totalLength > vibeCodingBleContract.maximumHandshakeBytes) {
        this.#refusedMessageId = fragment.header.messageId;
        throw new Error(`BLE link is not authenticated: a ${fragment.header.totalLength}-byte message arrived ` +
          `before the link handshake. If this repeats, ${LEGACY_FIRMWARE_HINT}`);
      }
      const message = (established ? this.#recordReassembler : this.#handshakeReassembler).push(frame);
      if (!message) return;
      if (isBleHandshakeMessage(message)) {
        await this.#handshake(message);
        return;
      }
      if (isLegacyBleSecureRecord(message)) {
        throw new Error(`BLE record uses the retired static-key format: ${LEGACY_FIRMWARE_HINT}`);
      }
      const link = this.#link;
      if (link.stage !== "established") {
        throw new Error("BLE record arrived before the link handshake completed");
      }
      const opened = decodeBleSecureRecord(message, link.keys.watchToBridge, "watch-to-bridge", link.receiveCounter);
      link.receiveCounter = opened.counter;
      const response = await this.#exchangeService.exchange(opened.plaintext, "ble");
      this.#onExchangeAuthenticated?.();
      link.sendCounter += 1n;
      await this.#send(encodeBleSecureRecord(response, link.keys.bridgeToWatch, "bridge-to-watch", link.sendCounter));
    } catch (error) {
      this.#onExchangeRejected?.();
      this.#clearReassembly();
      throw error;
    }
  }

  async #handshake(message: Uint8Array): Promise<void> {
    const kind = bleHandshakeMessageKind(message);
    if (kind === "watch-hello") {
      // Every (re)connect starts here. Whatever the previous link had agreed is
      // discarded before anything is answered.
      this.#link = { stage: "idle" };
      const { bridgeHello, pending } = respondToBleWatchHello(message, this.#authKey);
      this.#link = { stage: "answered", pending, answeredAtMs: this.#now() };
      await this.#send(bridgeHello);
      return;
    }
    if (kind !== "watch-finished") throw new Error("Unexpected BLE handshake message from the Watch");
    const link = this.#link;
    if (link.stage !== "answered") throw new Error("BLE handshake finished without a pending hello");
    this.#link = { stage: "idle" };
    if (this.#now() - link.answeredAtMs > this.#handshakeTimeoutMs) {
      throw new Error("BLE handshake timed out before the Watch finished it");
    }
    const keys = link.pending.complete(message);
    this.#link = { stage: "established", keys, receiveCounter: 0n, sendCounter: 0n };
  }
}
