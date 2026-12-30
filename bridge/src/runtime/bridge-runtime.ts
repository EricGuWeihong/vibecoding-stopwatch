import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";

import type { ApprovalBroker } from "../domain/approval-broker.ts";
import { LiveWatchSnapshotSource } from "../service/live-watch-snapshot.ts";
import type { SessionDiscoverySnapshot } from "../session-discovery.ts";
import type { ActiveWindowWatcher } from "../input/active-window-watch.ts";
import { WatchExchangeService } from "../service/watch-exchange-service.ts";
import { HttpsWatchServer } from "../transport/https-watch-server.ts";
import { RuntimeCommandRouter, type ProviderCommandAdapter, type RuntimeCommandRouterOptions } from "./command-router.ts";
import type { WatchQuestionPrompt } from "../../../shared/watch-ui/model.ts";
import { LiveWatchDeviceRegistry } from "./device-registry.ts";
import { createThrottledLog, logEnum, logText } from "./log-text.ts";
import { loadBridgeRuntimeConfig, type BridgeRuntimeConfig } from "./runtime-config.ts";
import type { ProviderId } from "../domain/session.ts";
import { coordinateDesktopFocusAdapters, selectDesktopConversation,
  type DesktopSessionFocusAdapter } from "../desktop/session-focus.ts";
import { defaultDesktopFocusAdapters } from "../desktop/codex-deep-link-focus.ts";
import { WifiVoiceSessionRouter, type VoicePromptAdapter } from "../voice/wifi-voice-session.ts";
import { voiceErrorCode, voiceErrorDetail } from "../voice/voice-failure.ts";
import type { VoicePcmSink, VoicePcmStart } from "../voice/pcm-session.ts";
import type { WatchExchangeContext } from "../service/watch-exchange-service.ts";
import { PersistentNotificationHistory } from "../domain/persistent-notification-history.ts";
import { NotificationHistory } from "../domain/notification-history.ts";
import type { ApprovalDecision } from "../domain/approval.ts";
import type { TransportAdapter } from "../transport/transport-adapter.ts";
import { BleWatchServer } from "../transport/ble-watch-server.ts";
import type { WatchCommand } from "../protocol/watch-command.ts";
import { writeBridgeHealthFile, type BridgeHealthState } from "./bridge-health.ts";
import { writeDesktopTiming } from "../desktop/desktop-timing.ts";
import { refreshesSnapshotLocally, shouldInvalidateSnapshot } from "./snapshot-invalidation.ts";
import { defaultVoiceSpoolDirectory } from "./user-config-paths.ts";
import type { DailySpend } from "../usage/daily-spend.ts";

export interface BridgeRuntimeOptions {
  readonly config?: BridgeRuntimeConfig;
  readonly controllerLeaseEpoch?: number;
  readonly focusAdapters?: readonly DesktopSessionFocusAdapter[];
  /** Which application a focus raised, so dictation can follow it. */
  readonly onApplicationFocused?: (provider: ProviderId, app: string) => void;
  readonly onConversationFocused?: (provider: ProviderId, sessionId: string) => void;
  readonly isConversationFocused?: (provider: ProviderId, sessionId: string) => boolean;
  readonly onApplicationFocusInvalidated?: (provider: ProviderId) => void;
  readonly providerAdapters?: readonly ProviderCommandAdapter[];
  /** DSH structured questions: what the Watch shows, and who answers it. */
  readonly getQuestion?: () => WatchQuestionPrompt | null;
  readonly questionAnswerer?: RuntimeCommandRouterOptions["questionAnswerer"];
  readonly discoverSessions?: (hostId: string) => Promise<SessionDiscoverySnapshot>;
  readonly discoverDshSessions?: (hostId: string) => Promise<SessionDiscoverySnapshot>;
  /** Estimated spend per local day for providers without a subscription quota. */
  readonly discoverSpend?: () => Promise<Partial<Record<ProviderId, DailySpend>>>;
  readonly approvalBroker?: ApprovalBroker;
  readonly approvalBrokers?: readonly ApprovalBroker[];
  readonly notificationHistoryPath?: string;
  readonly createVoiceSink?: (start: VoicePcmStart, context: WatchExchangeContext) =>
    VoicePcmSink | Promise<VoicePcmSink>;
  readonly voicePromptAdapters?: readonly VoicePromptAdapter[];
  readonly voiceSpoolDirectory?: string;
  /** Supplies the focused window shown on the Watch before a dictation Send. */
  readonly activeWindowWatcher?: ActiveWindowWatcher;
  /** Clears or submits the desktop field after a dictation was delivered. */
  readonly desktopInput?: {
    readonly clear: (command: Extract<WatchCommand, { readonly action: "desktop.input.clear" }>) => Promise<unknown>;
    readonly submit: (command: Extract<WatchCommand, { readonly action: "desktop.input.submit" }>) => Promise<unknown>;
  };
  readonly bleTransport?: TransportAdapter;
  /**
   * The live registry the caller already opened on `config.deviceRegistryPath`
   * (see `openLiveDeviceRegistry`). Each private read costs a PowerShell ACL
   * check (2-4 s on Windows), so startup reads it once instead of twice.
   */
  readonly deviceRegistry?: LiveWatchDeviceRegistry;
  readonly healthPath?: string;
  /**
   * Marks a finished DSH conversation read in Desktop. "unsupported" (an older
   * Companion) is fine: the Bridge still stops showing it as unread.
   */
  readonly markDshRead?: (sessionId: string, commandId: string) => Promise<"ok" | "unsupported">;
}

export interface RunningBridgeRuntime {
  readonly config: BridgeRuntimeConfig;
  readonly controllerLeaseEpoch: number;
  readonly notificationWriteErrors: readonly Error[];
  /** A provider's state changed: fold it into the snapshot now, not at the next tick. */
  pokeSnapshot(): void;
  close(): Promise<void>;
}

const EXCHANGE_REJECTION_REASONS = [
  "malformed_envelope", "unpaired_session", "authentication_failed", "replay_rejected",
] as const;
const VOICE_CANCEL_REASONS = ["user", "disconnect", "timeout", "capture_error"] as const;

function logUint32(value: unknown): string {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 0xffff_ffff
    ? String(value) : "invalid";
}

/**
 * The diagnostic suffix for a `voice.cancel` log line.
 *
 * The line is written before the request is validated, and the payload is
 * whatever the peer sent. Only enumerated words and a bounded non-negative
 * integer are let through; anything else is reported as `invalid`.
 */
export function describeVoiceCancel(type: string, payload: unknown): string {
  if (type !== "voice.cancel" || !payload || typeof payload !== "object" || Array.isArray(payload)) return "";
  const fields = payload as Record<string, unknown>;
  let detail = ` reason=${logEnum(fields.reason, VOICE_CANCEL_REASONS)}`;
  // Additive device diagnostics: a stalled capture is indistinguishable from a
  // healthy one from the desktop without them.
  if (fields.deviceCaptureStatus !== undefined) {
    // Both are uint32 on the wire (the firmware's capture-state enum and a byte count).
    detail += ` captureStatus=${logUint32(fields.deviceCaptureStatus)}` +
      ` capturedBytes=${logUint32(fields.deviceCapturedBytes)}`;
  }
  return detail;
}

/** A thrown focus error's code only - never its message, which may name a window. */
export function focusErrorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Za-z0-9_.-]{1,64}$/u.test(code) ? code : "unknown";
}

function createControllerLeaseEpoch(): number {
  let epoch = 0;
  while (epoch === 0) epoch = randomBytes(4).readUInt32BE(0);
  return epoch;
}

/**
 * Opens devices.json and keeps following it: a change - `bridge:unpair` among
 * them - applies to the next exchange without a restart.
 */
export function openLiveDeviceRegistry(path: string): Promise<LiveWatchDeviceRegistry> {
  return LiveWatchDeviceRegistry.open(path, {
    onChange: ({ authorised, reason }) => process.stdout.write(
      `VibeCoding Watch registry ${reason}: ${authorised} paired Watch(es) authorised\n`),
  });
}

export async function startBridgeRuntime(options: BridgeRuntimeOptions = {}): Promise<RunningBridgeRuntime> {
  const voiceChunkServed = { count: 0, totalMs: 0, maxMs: 0 };
  let voiceRefreshHeld = 0;
  const config = options.config ?? await loadBridgeRuntimeConfig();
  let healthState: BridgeHealthState = {
    bridge: { process: "starting", listener: "not_listening" },
    // A helper still opening in the background turns ready on the first
    // authenticated BLE exchange, like a recovered link.
    ble: { gatt: options.bleTransport ? (options.bleTransport.ready === false ? "not_ready" : "ready") : "disabled" },
    authentication: { result: "none", observedAt: null },
    snapshot: { lastPublishedAt: null },
    providers: {
      dsh: options.voicePromptAdapters?.some((adapter) => adapter.provider === "dsh")
        ? "unavailable" : "disabled",
    },
  };
  let healthWrites = Promise.resolve();
  const publishHealth = (): Promise<void> => {
    if (!options.healthPath) return Promise.resolve();
    const state = healthState;
    healthWrites = healthWrites.then(() => writeBridgeHealthFile(options.healthPath!, state)).catch((error) => {
      process.stderr.write(`VibeCoding health update failed: ${logText(error instanceof Error ? error.message : "unknown error")}\n`);
    });
    return healthWrites;
  };
  const healthTimestamp = (): string => new Date().toISOString();
  await publishHealth();
  // Re-read whenever devices.json changes, so `bridge:unpair` revokes a Watch
  // on its next exchange - over Wi-Fi and BLE alike, since both authenticate
  // through this view - without restarting the Bridge.
  const registryView = options.deviceRegistry ?? await openLiveDeviceRegistry(config.deviceRegistryPath);
  const registry = registryView.startup;
  const controller = registry.devices.find((device) => device.enabled && device.canControl) ?? null;
  const controllerLeaseEpoch = options.controllerLeaseEpoch ?? createControllerLeaseEpoch();
  const approvalBrokers = options.approvalBrokers ?? (options.approvalBroker ? [options.approvalBroker] : []);
  const currentApproval = () => approvalBrokers.map((broker) => broker.current).find((approval) => approval !== null) ?? null;
  const notificationWriteErrors: Error[] = [];
  const notifications = options.notificationHistoryPath
    ? await PersistentNotificationHistory.load(options.notificationHistoryPath, new Date().toISOString())
    : null;
  const memoryNotifications = new NotificationHistory();
  // Assigned once the exchange service exists; the source notifies it of changes
  // so a doorbell Watch can be told to poll now.
  let notifySnapshotChanged: () => void = () => undefined;
  const snapshotSource = new LiveWatchSnapshotSource({
    hostId: config.hostId,
    onChange: () => notifySnapshotChanged(),
    getApproval: currentApproval,
    ...(options.getQuestion ? { getQuestion: options.getQuestion } : {}),
    allowApproveAll: (approval) => Boolean(options.providerAdapters?.find(
      (adapter) => adapter.provider === approval.provider && adapter.supportsApprovalAll,
    )),
    projectSessions: (sessions) => (options.providerAdapters ?? []).reduce(
      (projected, adapter) => adapter.projectOwnership?.(projected) ?? projected,
      sessions,
    ),
    getNotifications: (nowIso) => notifications?.list(nowIso) ?? memoryNotifications.list(nowIso),
    ...(options.activeWindowWatcher
      ? { getActiveWindow: () => options.activeWindowWatcher!.current() }
      : {}),
    // Sourced from the adapters that actually exist, so the Watch cannot offer a
    // target this Bridge has no way to deliver to.
    inputTargets: (options.voicePromptAdapters ?? []).map((adapter) => adapter.provider),
    ...(options.discoverSessions ? { discoverSessions: options.discoverSessions } : {}),
    ...(options.discoverDshSessions ? { discoverDshSessions: options.discoverDshSessions } : {}),
    ...(options.discoverSpend ? { discoverSpend: options.discoverSpend } : {}),
  });
  const recordApproval = (approval: NonNullable<ReturnType<typeof currentApproval>>, decision: ApprovalDecision): void => {
    const occurredAt = new Date().toISOString();
    const item = {
      id: `${approval.requestId}:${decision}`,
      hostId: approval.hostId,
      provider: approval.provider,
      sessionId: approval.sessionId,
      title: approval.title,
      action: decision === "approve_once" ? "approved"
        : decision === "approve_for_session" ? "approved_all"
        : decision === "cancel" ? "interrupted" : "rejected",
      occurredAt,
      timeText: occurredAt.slice(11, 16),
    } as const;
    if (notifications) {
      void notifications.upsert(item, occurredAt).catch((error) => {
        notificationWriteErrors.push(error instanceof Error ? error : new Error("notification write failed"));
      });
    } else memoryNotifications.upsert(item, occurredAt);
  };
  const focusAdapters = coordinateDesktopFocusAdapters(
    options.focusAdapters ?? defaultDesktopFocusAdapters(),
  );
  /**
   * The conversation the Watch means when it addresses a provider by name.
   *
   * The Watch resolves its own default the same way - the provider's most
   * recently updated session - and drops the chosen session id when it targets
   * a window, so the id never reaches here. Recomputing it from the same rule
   * is what lets the desktop land on the conversation the Watch is naming on
   * its own screen instead of on whichever one happened to be open.
   */
  const focusConversation = async (provider: string,
                                   conversationId: string | undefined): Promise<boolean> => {
    if (provider !== "codex" && provider !== "claude" && provider !== "dsh") return false;
    const sessions = (snapshotSource.lastDiscovery?.sessions ?? []).filter(
      (session) => session.provider === provider && session.hostId === config.hostId &&
        session.connectivity !== "offline");
    const newest = selectDesktopConversation(sessions, provider, config.hostId, conversationId);
    const adapter = newest ? focusAdapters.find((candidate) => candidate.provider === provider) : undefined;
    if (!newest || !adapter) {
      // Says which half is missing. "The desktop did not switch" has two very
      // different causes - no session to switch to, and no adapter for the
      // provider - and neither left any trace at all.
      process.stdout.write(`VibeCoding Desktop no conversation for ${provider}` +
        ` (sessions=${sessions.length}${conversationId ? " selected" : " unselected"})\n`);
      return false;
    }
    const alreadyFocused = options.isConversationFocused?.(provider, newest.sessionId) === true;
    // Voice still performs a real focus every time so an application changed by
    // the user is restored. What it no longer does is erase a matching task
    // between that successful restore and paste merely because an identical BLE
    // request arrived. A different task invalidates immediately.
    if (!alreadyFocused) options.onApplicationFocusInvalidated?.(provider);
    const thrown: { code: string | null } = { code: null };
    const result = await adapter.focus(newest).catch((error: unknown) => {
      thrown.code = focusErrorCode(error);
      return { status: "failed" as const, reason: "focus adapter threw" };
    });
    // Only the status and an error code are logged, never an error message or
    // reason text: those can quote a window title, which may name a
    // conversation. A refused window raise is logged with its code by the
    // adapter itself (DSH: "VibeCoding DSH window activate failed (code=...)").
    const why = thrown.code ? ` code=${thrown.code}` : "";
    process.stdout.write(`VibeCoding Desktop conversation ${result.status} for ${provider}` +
      `${conversationId !== undefined ? " (selected)" : " (most recent)"}${why}\n`);
    if (result.status === "app_focused") {
      // Same bookkeeping the focus command performs: a Claude session hosted by
      // a terminal is delivered to that terminal, and without recording it the
      // dictation would be pasted into Claude Desktop instead.
      options.onApplicationFocused?.(provider, result.app);
      options.onConversationFocused?.(provider, newest.sessionId);
      return true;
    }
    if (result.status === "focused") {
      if (result.app) options.onApplicationFocused?.(provider, result.app);
      options.onConversationFocused?.(provider, newest.sessionId);
      return true;
    }
    if (alreadyFocused) options.onApplicationFocusInvalidated?.(provider);
    return false;
  };
  let lastMarkReadReport = "";
  const reportMarkRead = (line: string): void => {
    if (line === lastMarkReadReport) return;
    lastMarkReadReport = line;
    process.stderr.write(`${line}\n`);
  };
  const prepareConversation = (provider: string, conversationId?: string): Promise<boolean> =>
    focusConversation(provider, conversationId);
  const ensureConversation = (provider: string, conversationId?: string): Promise<boolean> =>
    focusConversation(provider, conversationId);
  const commandRouter = new RuntimeCommandRouter({
    localHostId: config.hostId,
    controllerWatchSessionId: controller?.sessionId ?? null,
    controllerLeaseEpoch,
    getSessions: () => snapshotSource.lastDiscovery?.sessions ?? [],
    getPendingApproval: currentApproval,
    focusAdapters,
    ...(options.onApplicationFocused ? { onApplicationFocused: options.onApplicationFocused } : {}),
    ...(options.onConversationFocused ? { onConversationFocused: options.onConversationFocused } : {}),
    ...(options.isConversationFocused ? { isConversationFocused: options.isConversationFocused } : {}),
    ...(options.onApplicationFocusInvalidated
      ? { onApplicationFocusInvalidated: options.onApplicationFocusInvalidated } : {}),
    ...(options.desktopInput ? { desktopInput: options.desktopInput } : {}),
    providerAdapters: options.providerAdapters,
    onApprovalResolved: recordApproval,
    // Answers are deliberately not recorded in notification history: its
    // action list is a closed enum on the device.
    ...(options.questionAnswerer ? { questionAnswerer: options.questionAnswerer } : {}),
    noticeReader: {
      markRead: async (command) => {
        const { provider, sessionId } = command.target;
        if (!snapshotSource.markNoticeRead(provider, sessionId)) return { status: "rejected", reason: "stale" };
        if (provider === "dsh" && options.markDshRead) {
          // Not awaited: the Watch has already cleared the row, and the Bridge
          // keeps it cleared whether or not Desktop can follow.
          void options.markDshRead(sessionId, command.commandId).then((outcome) => {
            if (outcome === "ok") snapshotSource.poke(true);
            else reportMarkRead("VibeCoding DSH mark-read unavailable: Companion or Desktop does not support it; " +
              "cleared on the Watch only");
          }, (error: unknown) => {
            reportMarkRead(`VibeCoding DSH mark-read failed: ${error instanceof Error ? logText(error.message, 240) : "unknown error"}`);
          });
        }
        return { status: "accepted" };
      },
    },
  });
  const releaseVoiceRefresh = (): void => {
    if (voiceRefreshHeld <= 0) return;
    voiceRefreshHeld -= 1;
    snapshotSource.resumeRefresh();
    // Rings once for an urgent change held back during the upload, if the
    // Watch has not been served it yet (a no-op otherwise).
    if (voiceRefreshHeld === 0) notifySnapshotChanged();
  };
  const voiceRouter = options.createVoiceSink ? new WifiVoiceSessionRouter({
      localHostId: config.hostId,
      controllerWatchSessionId: controller?.sessionId ?? null,
      controllerLeaseEpoch,
      getSessions: () => snapshotSource.lastDiscovery?.sessions ?? [],
      createSink: options.createVoiceSink,
      voiceSpoolDirectory: options.voiceSpoolDirectory ?? defaultVoiceSpoolDirectory(),
      promptAdapters: options.voicePromptAdapters,
      prepareConversation,
      ensureConversation,
      onUploadMeasured: ({ chunks, bytes, durationMs, msPerChunk }) => {
        // Splitting the per-chunk cost into the desktop's share and the rest
        // (device compute + network) is what decides whether compression or a
        // Bridge-side fix is the lever.
        const served = voiceChunkServed.count > 0
          ? ` bridge=${Math.round(voiceChunkServed.totalMs / voiceChunkServed.count)}ms avg` +
            `/${Math.round(voiceChunkServed.maxMs)}ms max over ${voiceChunkServed.count}`
          : "";
        process.stderr.write(`VibeCoding Voice upload ${chunks} chunks / ${bytes} bytes ` +
          `in ${Math.round(durationMs)}ms (${msPerChunk}ms per chunk)${served}\n`);
        voiceChunkServed.count = 0;
        voiceChunkServed.totalMs = 0;
        voiceChunkServed.maxMs = 0;
      },
      onIdleSessionExpired: ({ transportKind, phase, reconnectSafe, error }) => {
        // A recording suspends desktop discovery. Before this hook, a Watch that
        // sent voice.start but no audio left discovery suspended forever, so the
        // task list could go stale even after the failed voice UI disappeared.
        releaseVoiceRefresh();
        const detail = voiceErrorDetail(error);
        process.stderr.write(`VibeCoding Voice idle session expired: transport=${transportKind} ` +
          `phase=${phase}${detail ? ` (${logText(detail, 160)})` : ""}\n`);
        // Windows can retain a nominally Connected GATT session that no longer
        // carries notifications after the machine and Watch have both idled.
        // Only a background-detected BLE first-packet stall is safe evidence for
        // recycling here: doing it inside the exchange that is returning an
        // error would tear down the response before the Watch received it.
        if (transportKind === "ble" && phase === "awaiting_first_chunk" && reconnectSafe &&
            options.bleTransport?.kind === "ble" && options.bleTransport.requestReconnect) {
          healthState = { ...healthState, ble: { gatt: "not_ready" } };
          void publishHealth();
          process.stderr.write("VibeCoding BLE recovery requested after voice first-chunk timeout\n");
          options.bleTransport.requestReconnect("voice first-chunk timeout");
        }
      },
      onDesktopTiming: writeDesktopTiming,
      onProcessingSettled: ({ durationMs, outcome, error, observed }) => {
        const code = voiceErrorCode(error);
        const detail = voiceErrorDetail(error);
        const unobserved = observed ? "" : " (device had already stopped waiting)";
        process.stderr.write(outcome === "completed"
          ? `VibeCoding Voice processing completed in ${Math.round(durationMs)}ms${unobserved}\n`
          : `VibeCoding Voice processing failed in ${Math.round(durationMs)}ms: ` +
            `${code ?? "unknown"}${detail ? ` (${logText(detail, 160)})` : ""}${unobserved}\n`);
      },
    }) : null;
  const debugSnapshotPath = process.env.VIBECODING_DEBUG_SNAPSHOT_PATH;
  // Both of these lines can be produced at will by anything that can reach the
  // port, so they are rate limited rather than written once per request.
  const logRejectedExchange = createThrottledLog(
    (line) => void process.stderr.write(line), "Watch exchange rejections");
  const logFailedExchange = createThrottledLog(
    (line) => void process.stderr.write(line), "Watch exchange failures");
  const exchangeService = new WatchExchangeService({
    resolveAuthKey: (sessionId) => registryView.resolveAuthKey(sessionId),
    loadSnapshot: async (context) => {
      const snapshot = {
        ...await snapshotSource.load(),
        controllerLeaseEpoch: registryView.canControl(context.watchSessionId) ? controllerLeaseEpoch : 0,
      };
      // Opt-in only: a snapshot carries task titles and session identity, so it
      // is never written unless an operator names a path. A Watch that rejects
      // a snapshot reports one opaque decode status, which is not enough to
      // tell which field the desktop got wrong.
      if (debugSnapshotPath) {
        await writeFile(debugSnapshotPath, JSON.stringify(snapshot), { mode: 0o600 });
        process.stderr.write(`VibeCoding snapshot written to ${debugSnapshotPath}\n`);
      }
      const dshAvailable = snapshotSource.lastDiscovery?.providers.some(
        (provider) => provider.provider === "dsh" && provider.available,
      ) ?? false;
      healthState = { ...healthState, snapshot: { lastPublishedAt: healthTimestamp() },
        providers: { dsh: healthState.providers?.dsh === "disabled" ? "disabled"
          : dshAvailable ? "ready" : "unavailable" } };
      void publishHealth();
      return snapshot;
    },
    handleCommand: async (command, context) => {
      const result = await commandRouter.handle(command, context);
      if (command.action === "desktop.session.focus") {
        process.stdout.write(`VibeCoding Desktop focus ${command.target.provider} -> ${result.status}` +
          `${result.outcome ? ` (${result.outcome})` : ""}` +
          `${result.status === "rejected" ? ` (${result.reason})` : ""}\n`);
      }
      // Focusing a desktop task changes only Windows foreground state; it does
      // not change any task, approval, quota or notification included in the
      // Watch snapshot. Invalidating here forced the next Watch poll to transfer
      // a full snapshot immediately before Voice, adding BLE traffic at exactly
      // the point where the device starts streaming audio. Keep the last fresh
      // snapshot for navigation-only commands and invalidate only real data
      // mutations.
      if (refreshesSnapshotLocally(command, result)) {
        snapshotSource.noteCommandAccepted(command);
      } else if (shouldInvalidateSnapshot(command, result)) {
        snapshotSource.invalidate();
      }
      return result;
    },
    // Only urgent changes (approval, question, task status/attention) ring the
    // doorbell; titles, timestamps and quotas wait for the regular poll.
    snapshotVersion: () => snapshotSource.urgentVersion,
    ...(options.bleTransport ? {
      ringDoorbell: (stillNeeded?: () => boolean): Promise<boolean | null> =>
        bleServer?.ringDoorbell(stillNeeded) ?? Promise.resolve(false),
      // Voice owns the link while it uploads; a doorbell then only adds traffic
      // the Watch ignores. A change that arrives meanwhile rings on release.
      doorbellHeld: () => voiceRefreshHeld > 0,
    } : {}),
    bridgeCapabilities: ["notice.read"],
    handleVoice: voiceRouter ? async (type, payload, context) => {
      // Chunks and polls are high frequency and carry no decision; the four
      // lifecycle transitions are what reconstruct what the device actually did.
      const lifecycle = type !== "voice.chunk" && type !== "voice.status";
      if (lifecycle) {
        // Written before the payload has been validated, so nothing from it
        // reaches the log as text: each field is reduced to a known word or a
        // bounded number first.
        process.stderr.write(`VibeCoding Voice ${type}${describeVoiceCancel(type, payload)}\n`);
      }
      // Desktop discovery stalls the event loop this process shares with the
      // chunk uploads, so it is held off for the duration of an upload.
      if (type === "voice.start") {
        voiceRefreshHeld += 1;
        snapshotSource.suspendRefresh();
      }
      const startedAt = Date.now();
      try {
        const ack = await voiceRouter.handle(type, payload, context);
        if (lifecycle) {
          // These three fields are exactly what the Watch checks before it will
          // send a chunk, so a mismatch here is otherwise invisible on both ends.
          // The review text is never logged.
          const fields = ack as Partial<Record<"status" | "nextSequence" | "acceptedBytes" | "creditBytes", unknown>>;
          process.stderr.write(`VibeCoding Voice ${type} -> status=${String(fields.status)} ` +
            `next=${String(fields.nextSequence)} accepted=${String(fields.acceptedBytes)} ` +
            `credit=${String(fields.creditBytes)}\n`);
        }
        return ack;
      } finally {
        // `voice.start` builds the cloud sink synchronously and the Watch only
        // waits 10s for it. A slow build makes the device abandon a session the
        // Bridge considers healthy, which is otherwise invisible here.
        const elapsed = Date.now() - startedAt;
        if (lifecycle && elapsed >= 1_000) {
          process.stderr.write(`VibeCoding Voice ${type} took ${elapsed}ms (Watch timeout is 10000ms)\n`);
        }
        // Release on every way an upload can end, including the failures that
        // never reach finish - otherwise discovery would stay off for good.
        if (type === "voice.finish" || type === "voice.cancel") releaseVoiceRefresh();
      }
    } : undefined,
    onExchangeRejected: ({ reason }) => {
      // The reason is one of four fixed words. The accompanying detail is the
      // parser's own message about bytes an unauthenticated peer sent, so it is
      // deliberately not written.
      logRejectedExchange(`VibeCoding Watch exchange rejected: ${logEnum(reason, EXCHANGE_REJECTION_REASONS)}\n`);
    },
    onVoiceDiagnostic: ({ stage, category, code, detail }) => {
      // `code` names the subsystem and `detail` carries bounded measurements
      // such as `peak=3 rms=1 bytes=160000`. Neither includes a credential, a
      // session id or any transcript text.
      const suffix = `${code ? ` code=${code}` : ""}${detail ? ` (${logText(detail, 160)})` : ""}`;
      process.stderr.write(`VibeCoding Voice ${stage} failed: ${category}${suffix}\n`);
      // A rejection with neither code nor detail means the thrower did not use
      // VoiceFailure, so the real reason never reaches this log at all.
      if (!code && !detail) {
        process.stderr.write(`VibeCoding Voice ${stage} rejection had no structured cause\n`);
      }
    },
  });
  notifySnapshotChanged = () => exchangeService.notifySnapshotChanged();
  const server = new HttpsWatchServer({
    tls: { key: config.tlsKey, cert: config.tlsCert, minVersion: "TLSv1.2" },
    exchangeService,
    onExchangeServed: ({ requestBytes, responseBytes, durationMs, statusCode }) => {
      if (statusCode !== 200) {
        logFailedExchange(`VibeCoding Watch exchange ${statusCode} ` +
          `in=${requestBytes}B out=${responseBytes}B ${durationMs}ms\n`);
        return;
      }
      // Chunk uploads measured 832ms each end to end while the Bridge appeared
      // fast, so the desktop share of that has to be measured rather than
      // assumed. Chunks are ~11 KiB; snapshot polls are ~300 B.
      const chunkLike = requestBytes > 4_096;
      if (chunkLike) {
        voiceChunkServed.count += 1;
        voiceChunkServed.totalMs += durationMs;
        voiceChunkServed.maxMs = Math.max(voiceChunkServed.maxMs, durationMs);
        return;
      }
      if (durationMs >= 1_000) {
        process.stderr.write(`VibeCoding Watch exchange ${statusCode} ` +
          `in=${requestBytes}B out=${responseBytes}B ${durationMs}ms\n`);
      }
    },
  });
  const bleServer = options.bleTransport && controller
    ? new BleWatchServer({
        transport: options.bleTransport,
        authKey: controller.authKey,
        exchangeService,
        onExchangeAuthenticated: () => {
          healthState = { ...healthState, ble: { gatt: "ready" },
            authentication: { result: "succeeded", observedAt: healthTimestamp() } };
          void publishHealth();
        },
        onExchangeRejected: () => {
          healthState = { ...healthState,
            authentication: { result: "rejected", observedAt: healthTimestamp() } };
          void publishHealth();
        },
      })
    : null;
  // Without this a device that stalls mid-upload leaves the session recording
  // forever: it sends nothing, so nothing ever evaluates the timeout, and the
  // failure produces no diagnostics at all.
  const idleSweep = voiceRouter ? setInterval(() => {
    void voiceRouter.expireIdleSessions().catch(() => undefined);
  }, 2_000) : null;
  idleSweep?.unref();
  // Raw audio is retained only so an interrupted upload can resume. Whatever
  // was left behind is removed once when the Bridge starts and every five
  // minutes after that; only counts are logged.
  const sweepVoiceSpool = (): void => {
    void voiceRouter?.sweepVoiceSpool().then((result) => {
      if (result && result.removedExpired + result.removedForSpace > 0) {
        process.stdout.write(`VibeCoding Voice spool cleaned: ${result.removedExpired} expired, ` +
          `${result.removedForSpace} over the size limit, ${result.retained} retained\n`);
      }
    }).catch((error: unknown) => {
      process.stderr.write(`VibeCoding Voice spool cleanup failed: ${
        logText(error instanceof Error ? error.message : "unknown error")}\n`);
    });
  };
  sweepVoiceSpool();
  const spoolSweep = voiceRouter ? setInterval(sweepVoiceSpool, 5 * 60_000) : null;
  spoolSweep?.unref();
  try {
    await server.listen(config.port, config.listenHost);
    bleServer?.start();
    snapshotSource.start();
  } catch (error) {
    healthState = { ...healthState, bridge: { process: "stopped", listener: "not_listening" },
      ble: { gatt: options.bleTransport ? "not_ready" : "disabled" } };
    await publishHealth();
    await server.close().catch(() => undefined);
    throw error;
  }
  healthState = { ...healthState, bridge: { process: "running", listener: "listening" } };
  await publishHealth();
  const healthHeartbeat = options.healthPath ? setInterval(() => { void publishHealth(); }, 5_000) : null;
  healthHeartbeat?.unref();
  return {
    config,
    controllerLeaseEpoch,
    notificationWriteErrors,
    pokeSnapshot: () => snapshotSource.poke(),
    close: async () => {
      if (idleSweep) clearInterval(idleSweep);
      if (spoolSweep) clearInterval(spoolSweep);
      if (healthHeartbeat) clearInterval(healthHeartbeat);
      snapshotSource.close();
      exchangeService.close();
      healthState = { ...healthState, bridge: { process: "stopping", listener: "not_listening" },
        ble: { gatt: options.bleTransport ? "not_ready" : "disabled" } };
      await publishHealth();
      await Promise.all([server.close(), bleServer?.close() ?? Promise.resolve()]);
      await voiceRouter?.close();
      await notifications?.flush();
      const closeable = new Set<VoicePromptAdapter | ProviderCommandAdapter>([
        ...(options.voicePromptAdapters ?? []), ...(options.providerAdapters ?? []),
      ]);
      for (const adapter of closeable) {
        (adapter as (VoicePromptAdapter | ProviderCommandAdapter) & { close?: () => void }).close?.();
      }
      for (const broker of approvalBrokers) broker.close();
      healthState = { ...healthState, bridge: { process: "stopped", listener: "not_listening" } };
      await publishHealth();
    },
  };
}
