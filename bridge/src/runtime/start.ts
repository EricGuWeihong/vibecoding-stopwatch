import { platform } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { openLiveDeviceRegistry, startBridgeRuntime } from "./bridge-runtime.ts";
import { loadBridgeRuntimeConfig, readBridgeRuntimeConfigFileEnvironment } from "./runtime-config.ts";
import { defaultBleHelperConfigPath, defaultBridgeHealthPath, defaultBridgeRuntimeConfigPath, defaultClaudeHookRuntimeConfigPath, defaultDshCompanionRuntimeConfigPath, defaultNotificationHistoryPath, defaultVoiceRuntimeConfigPath } from "./user-config-paths.ts";
import { createVoiceSinkFactoryFromEnvironment } from "../asr/voice-runtime.ts";
import { resolveVoiceRuntimeEnvironment } from "../asr/voice-user-config.ts";
import { ActiveWindowPromptAdapter } from "../input/active-window-adapter.ts";
import { writeDesktopTiming } from "../desktop/desktop-timing.ts";
import { ActiveWindowInput } from "../input/active-window-input.ts";
import { ActiveWindowWatcher } from "../input/active-window-watch.ts";
import { DesktopDeliveryController } from "../input/desktop-delivery-controller.ts";
import { createManagedCodexProvider } from "../providers/codex/managed-provider.ts";
import { ReconnectingDesktopIpcClient } from "../providers/codex/desktop-ipc-reconnecting.ts";
import { DesktopIpcClient } from "../providers/codex/desktop-ipc-client.ts";
import { createCodexDesktopServerVerifier } from "../providers/codex/desktop-ipc-server-identity.ts";
import { CLAUDE_OAUTH_USAGE_FLAG, CODEX_DESKTOP_IPC_FLAG, featureEnabled } from "./feature-flags.ts";
import { CodexDesktopApprovalProvider, composeCodexApprovalProviders } from "../providers/codex/desktop-approval-provider.ts";
import { ManagedClaudePermissionProvider } from "../providers/claude/managed-permission-provider.ts";
import { ClaudePermissionHookServer } from "../providers/claude/permission-hook-server.ts";
import { loadClaudePermissionHookConfig } from "../providers/claude/permission-hook-config.ts";
import { ApprovalBroker } from "../domain/approval-broker.ts";
import { logText } from "./log-text.ts";
import { redirectProcessOutputToRotatingLog } from "./rotating-log.ts";
import { bleHelperFromEnvironment, loadBleHelperConfig } from "./ble-helper-config.ts";
import { bleTransportEnabled, startOptionalBleTransport, type PendingBleTransport } from "./optional-ble-transport.ts";
import type { VoicePromptAdapter } from "../voice/wifi-voice-session.ts";
import { loadDshCompanionConfig } from "../providers/dsh/companion-config.ts";
import { DshCompanionClient } from "../providers/dsh/companion-client.ts";
import { DSH_COMPANION_MINIMUM_VERSION } from "../providers/dsh/companion-auth.ts";
import { DshDesktopAdapter } from "../providers/dsh/desktop-adapter.ts";
import { DshApprovalAdapter, DshApprovalClient } from "../providers/dsh/approval-adapter.ts";
import { DshQuestionAdapter, DshQuestionClient } from "../providers/dsh/question-adapter.ts";
import { discoverLocalDshSessions, discoverLocalSessions } from "../session-discovery.ts";
import { defaultDesktopFocusAdapters } from "../desktop/codex-deep-link-focus.ts";
import { startWindowsBridgeDiscovery } from "../network/windows-mdns.ts";
import { createLocalSpendDiscovery } from "../usage/local-spend-discovery.ts";

export function voicePromptAdaptersForPlatform(
  platformName: NodeJS.Platform,
  codex: VoicePromptAdapter | null,
  windowInput: VoicePromptAdapter | null,
  dsh: VoicePromptAdapter | null = null,
): readonly VoicePromptAdapter[] {
  return [
    ...(platformName !== "win32" && codex ? [codex] : []),
    ...(windowInput ? [windowInput] : []),
    ...(dsh ? [dsh] : []),
  ];
}

export function desktopInputSupportedOnPlatform(platformName: NodeJS.Platform): boolean {
  return platformName === "darwin" || platformName === "win32";
}

const START_USAGE = "Usage: bridge:start [--config /path/to/runtime.json] [--log-file /path/to/bridge.log]";

function startArguments(argv: readonly string[]): { readonly configPath: string | null; readonly logFile: string | null } {
  let configPath: string | null = null;
  let logFile: string | null = null;
  if (argv.length % 2 !== 0) throw new Error(START_USAGE);
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error(START_USAGE);
    if (key === "--config" && configPath === null) configPath = resolve(value);
    else if (key === "--log-file" && logFile === null) logFile = resolve(value);
    else throw new Error(START_USAGE);
  }
  return { configPath, logFile };
}

function runtimeConfigPath(argv: readonly string[]): string | null {
  return startArguments(argv).configPath;
}

/**
 * Everything a running Bridge needs, assembled once.
 *
 * Pairing used to bring the Bridge up itself with `startBridgeRuntime({ config })`
 * and nothing else, so the Bridge a wearer got immediately after pairing had no
 * voice sink, no provider adapters and no window input - and the only symptom
 * was `voice_unsupported` on the Watch, which reads as a missing configuration
 * rather than as the wrong entry point. Both entry points now assemble here;
 * they differ only in how they wait for a signal to stop.
 */
export async function startConfiguredBridge(explicitConfigPath: string | null = null):
  Promise<{ readonly close: () => Promise<void> }> {
  // Startup used to take tens of seconds to listen: every private file read or
  // write starts powershell.exe for its ACL check (seconds each, several in
  // series), and the BLE helper only reports ready once it has found and
  // subscribed to the Watch.
  // Independent reads now run together (their ACL checks share one
  // PowerShell), the registry is read once, and BLE and the Codex Desktop IPC
  // connect in the background.
  const timing = (phase: string, since: number): void => {
    process.stderr.write(`VibeCoding startup timing ${phase} ${Math.round(performance.now() - since)}ms\n`);
  };
  const timed = <T>(phase: string, work: () => Promise<T>): Promise<T> => {
    const since = performance.now();
    return work().finally(() => timing(phase, since));
  };
  const startedAt = performance.now();
  // Node start-up and module loading, measured from the process time origin.
  timing("process-boot", 0);
  const hasEnvironmentConfig = Boolean(process.env.VIBECODING_TLS_KEY);
  // Plain JSON; the key files it names are opened with everything else below.
  const configEnvironment = explicitConfigPath
    ? await readBridgeRuntimeConfigFileEnvironment(explicitConfigPath)
    : hasEnvironmentConfig
      ? process.env
      : await readBridgeRuntimeConfigFileEnvironment(defaultBridgeRuntimeConfigPath());
  const voiceConfigPath = explicitConfigPath
    ? join(dirname(explicitConfigPath), "voice.json")
    : defaultVoiceRuntimeConfigPath();
  const hookConfigPath = explicitConfigPath
    ? join(dirname(explicitConfigPath), "claude-hook.json")
    : defaultClaudeHookRuntimeConfigPath();
  const dshConfigPath = explicitConfigPath
    ? join(dirname(explicitConfigPath), "deepseek-harness-companion.json")
    : defaultDshCompanionRuntimeConfigPath();
  const bleConfigPath = explicitConfigPath
    ? join(dirname(explicitConfigPath), "ble-helper.json") : defaultBleHelperConfigPath();
  const bleEnabled = bleTransportEnabled(process.env);
  const approvalBroker = new ApprovalBroker();
  // Independent of each other; failures are still reported in the order the
  // reads used to run in. Both the Codex provider and the registry only use
  // values that `loadBridgeRuntimeConfig` validates; a config it rejects is
  // reported first.
  const [configResult, voiceResult, hookResult, dshResult, bleConfigResult, registryResult, codexResult] =
    await Promise.allSettled([
      timed("runtime-config", () => loadBridgeRuntimeConfig(configEnvironment)),
      timed("voice-config", () => resolveVoiceRuntimeEnvironment(voiceConfigPath)),
      timed("claude-hook-config", async () => process.env.VIBECODING_CLAUDE_HOOK_TOKEN
        ? { token: process.env.VIBECODING_CLAUDE_HOOK_TOKEN,
            port: Number(process.env.VIBECODING_CLAUDE_HOOK_PORT ?? "9444") }
        : await loadClaudePermissionHookConfig(hookConfigPath)),
      timed("dsh-config", async () => platform() === "win32"
        ? await loadDshCompanionConfig(dshConfigPath).catch((error) => {
            process.stderr.write(`VibeCoding DSH adapter unavailable: ${logText(error instanceof Error ? error.message : "unknown error")}\n`);
            return null;
          })
        : null),
      // Whichever way the helper is named, it is launched only against a pinned
      // SHA-256: the environment variable must bring its own.
      timed("ble-helper-config", async () => !bleEnabled ? null
        : bleHelperFromEnvironment(process.env) ?? await loadBleHelperConfig(bleConfigPath)),
      // Opened once and handed to the runtime, which keeps following the file
      // so that `bridge:unpair` still takes effect without a restart.
      timed("device-registry", () => openLiveDeviceRegistry(configEnvironment.VIBECODING_DEVICE_REGISTRY ?? "")),
      timed("codex-provider", () => createManagedCodexProvider(configEnvironment.VIBECODING_HOST_ID ?? "", { broker: approvalBroker })
        .catch((error) => {
          process.stderr.write(`VibeCoding Codex adapter unavailable: ${logText(error instanceof Error ? error.message : "unknown error")}\n`);
          return null;
        })),
    ]);
  const codexProvider = codexResult.status === "fulfilled" ? codexResult.value : null;
  for (const result of [configResult, voiceResult, hookResult, dshResult, bleConfigResult, registryResult]) {
    if (result.status === "rejected") {
      codexProvider?.close();
      throw result.reason;
    }
  }
  const config = (configResult as PromiseFulfilledResult<Awaited<ReturnType<typeof loadBridgeRuntimeConfig>>>).value;
  const voiceProfile = (voiceResult as PromiseFulfilledResult<Awaited<ReturnType<typeof resolveVoiceRuntimeEnvironment>>>).value;
  const hookConfig = (hookResult as PromiseFulfilledResult<{ readonly port: number; readonly token: string } | null>).value;
  const dshConfig = (dshResult as PromiseFulfilledResult<Awaited<ReturnType<typeof loadDshCompanionConfig>> | null>).value;
  const configuredBle = (bleConfigResult as PromiseFulfilledResult<Awaited<ReturnType<typeof loadBleHelperConfig>>>).value;
  const liveRegistry = (registryResult as PromiseFulfilledResult<Awaited<ReturnType<typeof openLiveDeviceRegistry>>>).value;
  const registry = liveRegistry.startup;
  const createVoiceSink = createVoiceSinkFactoryFromEnvironment(voiceProfile.environment);
  // Follow the already-running Desktop owner. Never resume its task on the
  // Bridge's independent CLI process just to intercept an approval.
  const desktopInputPlatform = desktopInputSupportedOnPlatform(platform());
  const desktopInputDriver = desktopInputPlatform ? new ActiveWindowInput() : null;
  // The Desktop IPC pipe is an interface Codex has not published, so it is used
  // only when explicitly enabled; and before every connection the process
  // serving the pipe must be Codex itself.
  const desktopIpcEnabled = platform() === "win32" && featureEnabled(CODEX_DESKTOP_IPC_FLAG);
  const verifyCodexDesktopServer = createCodexDesktopServerVerifier(
    (pipeName) => desktopInputDriver
      ? desktopInputDriver.pipeServerImage(pipeName)
      : Promise.reject(new Error("no helper is available to identify the pipe server")));
  const desktopIpc = desktopIpcEnabled
    ? new ReconnectingDesktopIpcClient({
        createClient: () => new DesktopIpcClient({ verifyServer: verifyCodexDesktopServer }),
      })
    : null;
  const codexDesktopApprovals = desktopIpc
    ? new CodexDesktopApprovalProvider(config.hostId, desktopIpc, approvalBroker) : null;
  if (desktopIpc) {
    // The client retries on its own; the first attempt must not hold up listening.
    const since = performance.now();
    void desktopIpc.connect().then(() => {
      timing("codex-desktop-ipc-connected", since);
      process.stdout.write("VibeCoding Codex Desktop approval IPC connected (manual decisions only)\n");
    }, () => {
      timing("codex-desktop-ipc-unavailable", since);
      process.stderr.write("VibeCoding Codex Desktop approvals unavailable: Desktop IPC is not connected\n");
    });
  } else if (platform() === "win32") {
    process.stdout.write(`VibeCoding Codex Desktop approvals are off: they use an unpublished Codex ` +
      `interface. Set ${CODEX_DESKTOP_IPC_FLAG}=1 to relay them to the Watch.\n`);
  }
  if (!featureEnabled(CLAUDE_OAUTH_USAGE_FLAG)) {
    process.stdout.write(`VibeCoding Claude subscription usage is off: it uses an unpublished endpoint. ` +
      `Set ${CLAUDE_OAUTH_USAGE_FLAG}=1 to show it; estimated spend is shown otherwise.\n`);
  }
  const claudeProvider = hookConfig
    ? new ManagedClaudePermissionProvider(config.hostId, approvalBroker, {
        // Only the tool name is logged; the operation itself stays off the log.
        onNotOffered: (tool) => process.stdout.write(
          `VibeCoding Claude approval left to the desktop prompt: ${logText(tool, 64)} ` +
          "cannot be shown whole on the Watch\n"),
      })
    : null;
  const claudeHookServer = claudeProvider ? new ClaudePermissionHookServer({
    token: hookConfig!.token,
    handle: (payload, signal) => claudeProvider.handlePermission(payload, signal),
  }) : null;
  const dshClient = dshConfig ? new DshCompanionClient(dshConfig) : null;
  const dshApprovals = dshConfig
    ? new DshApprovalAdapter(config.hostId, new DshApprovalClient(dshConfig), approvalBroker) : null;
  // Polls only sessions the Companion reports as waiting on a question; an older
  // Companion reports none, so this stays idle there.
  // The runtime does not exist yet; a question that appears or goes is folded
  // into the snapshot at once instead of at the next background tick.
  let pokeSnapshot: () => void = () => undefined;
  const dshQuestions = dshConfig
    ? new DshQuestionAdapter(config.hostId, new DshQuestionClient(dshConfig), { onChange: () => pokeSnapshot() })
    : null;
  // Claude is deliberately absent: `--print --resume` starts a separate headless
  // process replaying the transcript from disk, so the text never reaches the
  // window the user is looking at. Claude sessions stay visible for review and
  // approval, and dictation reaches them through the focused window instead.
  // See docs/product/decision-log.md.
  // Which application the last focus raised, per provider. Dictation is
  // addressed by provider name, but a Claude session running in a terminal is
  // hosted by the terminal - without this the text went to Claude Desktop while
  // the focus command had just brought the terminal forward.
  const focusedApplications = new Map<string, string>();
  const focusedConversations = new Map<string, string>();
  const dshAdapter = dshClient
    ? new DshDesktopAdapter(dshClient, desktopInputDriver ?? undefined)
    : null;
  const deliveryController = desktopInputDriver ? new DesktopDeliveryController(desktopInputDriver) : null;
  const activeWindowInput = desktopInputPlatform
    ? new ActiveWindowPromptAdapter({
        input: desktopInputDriver!,
        // Windows now retains the exact HWND/PID selected during Voice Start.
        // Re-activating that exact token immediately before paste is safe even
        // with multiple provider windows, and closes the focus-change race.
        activateBeforePaste: true,
        onTiming: writeDesktopTiming,
        resolveApplication: (provider) => focusedApplications.get(provider) ??
          (platform() === "win32" ? `provider:${provider}` : null),
        isConversationFocused: (provider, conversationId) =>
          focusedConversations.get(provider) === conversationId,
        onDelivered: (delivery) => deliveryController!.record(delivery),
        // Both states are reported. "verified=unknown" alone reads as success and
        // is the normal case for an application that hides its text, so it could
        // not be told apart from a Cmd+V that reached no field at all.
        // Named by application, never by window title: a title is the document,
        // conversation or page the wearer has open, which has no place in a log.
        onDelivery: ({ application, verified, editableFocused, focusedRole }) => process.stdout.write(
          `VibeCoding Input delivered to ${logText(application, 128)} ` +
          `(verified=${verified === null ? "unknown" : verified}` +
          ` editable=${editableFocused === null ? "unknown" : editableFocused}` +
          `${focusedRole ? ` role=${logText(focusedRole, 64)}` : ""})\n`),
      })
    : null;
  const activeWindowWatcher = platform() === "darwin" ? new ActiveWindowWatcher({ hostId: config.hostId }) : undefined;
  // Same helper as delivery, so Reset and Enter act on the field the text landed
  // in rather than on a separately tracked idea of where it went.
  const desktopInput = deliveryController || dshAdapter ? {
    clear: (command: Parameters<DesktopDeliveryController["clear"]>[0]) => command.target.provider === "dsh"
      ? dshAdapter!.clear(command)
      : deliveryController ? deliveryController.clear(command) : Promise.reject(new Error("Desktop input is unavailable")),
    submit: (command: Parameters<DesktopDeliveryController["submit"]>[0]) => command.target.provider === "dsh"
      ? dshAdapter!.submit(command)
      : deliveryController ? deliveryController.submit(command) : Promise.reject(new Error("Desktop input is unavailable")),
  } : undefined;
  const voicePromptAdapters = createVoiceSink
    ? voicePromptAdaptersForPlatform(platform(), codexProvider, activeWindowInput, dshAdapter)
    : [];
  const codexApprovalAdapter = codexDesktopApprovals
    ? composeCodexApprovalProviders(codexDesktopApprovals, codexProvider) : codexProvider;
  const providerAdapters = [...(codexApprovalAdapter ? [codexApprovalAdapter] : []),
    ...(claudeProvider ? [claudeProvider] : []), ...(dshApprovals ? [dshApprovals] : [])];
  const focusAdapters = [...defaultDesktopFocusAdapters(), ...(dshAdapter ? [dshAdapter] : [])];
  let bleTransport: PendingBleTransport | undefined;
  const bleHelper = configuredBle?.executablePath;
  if (!bleEnabled) process.stdout.write("VibeCoding BLE disabled by VIBECODING_BLE=off; Wi-Fi only\n");
  if (bleHelper && configuredBle) {
    // The helper is ready only once it has found the Watch; listen meanwhile.
    const since = performance.now();
    bleTransport = startOptionalBleTransport({
      executable: bleHelper,
      executableSha256: configuredBle.executableSha256,
      registry,
    });
    void bleTransport?.opened.then((ready) => timing(ready ? "ble-ready" : "ble-unavailable", since));
  }
  let runtime;
  const runtimeSince = performance.now();
  try {
    runtime = await startBridgeRuntime({ config, createVoiceSink, voicePromptAdapters,
      healthPath: explicitConfigPath ? join(dirname(explicitConfigPath), "bridge-health.json") : defaultBridgeHealthPath(),
      providerAdapters,
      focusAdapters,
      discoverSessions: async (hostId) => {
        const discovered = await discoverLocalSessions(hostId);
        codexDesktopApprovals?.syncSessions(discovered.sessions);
        return discovered;
      },
      ...(dshClient ? {
        discoverDshSessions: async (hostId: string) => {
          const discovered = await discoverLocalDshSessions(hostId, { dshCompanion: dshClient });
          dshApprovals?.syncSessions(discovered.sessions);
          // A failed discovery says nothing about whether a question is still
          // pending; only a confirmed list may withdraw one.
          if (discovered.providers.some((provider) => provider.provider === "dsh" && provider.available)) {
            dshQuestions?.syncTasks(discovered.tasks);
            // Publish a newly waiting session together with its question when
            // the Companion answers quickly; never hold the snapshot past 300 ms.
            await dshQuestions?.settleNewQuestions(300);
          }
          return discovered;
        },
      } : {}),
      ...(dshClient ? {
        markDshRead: (sessionId: string, commandId: string) => dshClient.markRead(sessionId, commandId),
      } : {}),
      ...(dshQuestions ? {
        getQuestion: () => dshQuestions.current(),
        questionAnswerer: { answerQuestion: (command) => dshQuestions.answerQuestion(command) },
      } : {}),
      discoverSpend: createLocalSpendDiscovery(),
      onApplicationFocused: (provider, app) => {
        focusedApplications.set(provider, app);
        process.stdout.write(`VibeCoding Desktop raised ${logText(app, 160)} for ${provider}\n`);
      },
      onConversationFocused: (provider, sessionId) => {
        focusedConversations.set(provider, sessionId);
        if (provider === "codex") void codexDesktopApprovals?.watchSession(sessionId).catch(() => undefined);
        if (provider === "dsh") void dshApprovals?.observeSession(sessionId).catch(() => undefined);
      },
      isConversationFocused: (provider, sessionId) =>
        focusedConversations.get(provider) === sessionId,
      onApplicationFocusInvalidated: (provider) => {
        focusedApplications.delete(provider);
        focusedConversations.delete(provider);
      },
      ...(activeWindowWatcher ? { activeWindowWatcher } : {}),
      ...(desktopInput ? { desktopInput } : {}),
      bleTransport,
      deviceRegistry: liveRegistry,
      approvalBrokers: [approvalBroker],
      notificationHistoryPath: explicitConfigPath
        ? join(dirname(explicitConfigPath), "notifications.json")
        : defaultNotificationHistoryPath() });
  } catch (error) {
    dshApprovals?.close(); dshQuestions?.close(); codexDesktopApprovals?.close(); desktopIpc?.close();
    await bleTransport?.close();
    throw error;
  }
  let claudeHookPort: number | null = null;
  try {
    claudeHookPort = claudeHookServer
      ? await claudeHookServer.listen(hookConfig!.port, "127.0.0.1")
      : null;
  } catch (error) {
    dshApprovals?.close(); dshQuestions?.close(); codexDesktopApprovals?.close(); desktopIpc?.close();
    await bleTransport?.close();
    await runtime.close();
    throw error;
  }
  pokeSnapshot = () => runtime.pokeSnapshot();
  timing("runtime-start", runtimeSince);
  timing("total", startedAt);
  timing("listening-since-process-start", 0);
  process.stdout.write(`VibeCoding Bridge listening on ${runtime.config.listenHost}:${runtime.config.port}\n`);
  dshApprovals?.start();
  dshQuestions?.start();
  if (dshApprovals) {
    process.stdout.write(`VibeCoding DSH approvals: Companion >=${DSH_COMPANION_MINIMUM_VERSION} required,` +
      " explicit one-shot decisions only\n");
  }
  // On a network that requires an HTTP proxy, Node's fetch does not read the
  // proxy environment variables by default: it honours HTTP_PROXY/HTTPS_PROXY
  // only when NODE_USE_ENV_PROXY is set. Without it outbound requests bypass
  // the proxy and fail, which is indistinguishable from an expired grant.
  if ((process.env.HTTPS_PROXY ?? process.env.HTTP_PROXY ?? process.env.https_proxy ??
       process.env.http_proxy) && !process.env.NODE_USE_ENV_PROXY) {
    process.stdout.write(
      "VibeCoding WARNING: a proxy is configured but NODE_USE_ENV_PROXY is unset, so outbound " +
      "fetch ignores it. Export NODE_USE_ENV_PROXY=1 and restart, or usage will read SEE /STATUS.\n");
  }
  // Voice silently defaulting to off was previously indistinguishable from a
  // cloud failure, so the posture is stated on every start.
  if (createVoiceSink) {
    const targets = voicePromptAdapters.map((adapter) => adapter.provider).join(", ") || "none";
    process.stdout.write(
      `VibeCoding Voice enabled (Bailian ASR, profile from ${voiceProfile.source}); Input targets: ${targets}\n`);
  } else {
    process.stdout.write(
      `VibeCoding Voice DISABLED (${voiceProfile.source}) - the Watch will report voice_unsupported. ` +
      `Run bridge:voice-config, then restart.\n`);
  }
  if (claudeHookPort !== null) {
    process.stdout.write(`VibeCoding Claude PermissionRequest Hook listening on 127.0.0.1:${claudeHookPort}\n`);
  }
  if (platform() === "win32") {
    process.stdout.write("VibeCoding Claude Desktop approvals unavailable: no authorized external renderer interface; CLI Hook is separate\n");
  }
  // Existing macOS system mDNS and transport/configuration remain untouched.
  const discovery = platform() === "win32" ? startWindowsBridgeDiscovery({
    hostId: config.hostId,
    port: config.port,
    onStatus: (message) => process.stdout.write(`VibeCoding Wi-Fi discovery: ${logText(message, 240)}\n`),
  }) : null;
  let closing = false;
  return {
    close: async () => {
      if (closing) return;
      closing = true;
      dshApprovals?.close(); dshQuestions?.close();
      codexDesktopApprovals?.close();
      desktopIpc?.close();
      await Promise.all([runtime.close(), claudeHookServer?.close() ?? Promise.resolve(),
        discovery?.close() ?? Promise.resolve()]);
    },
  };
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const options = startArguments(argv);
  // Autostart passes --log-file: the Bridge then writes its own log and keeps
  // it within a fixed size, instead of a shell redirect that only ever grows.
  if (options.logFile) redirectProcessOutputToRotatingLog(options.logFile);
  const bridge = await startConfiguredBridge(options.configPath);
  const stop = () => void bridge.close().finally(() => process.exit(0));
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

export const bridgeStartTest = { runtimeConfigPath, startArguments };

const entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (import.meta.url === entry) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : "unknown startup failure";
    process.stderr.write(`VibeCoding Bridge failed to start: ${message}\n`);
    process.exitCode = 1;
  });
}
