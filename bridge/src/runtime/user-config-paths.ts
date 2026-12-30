import { homedir, platform } from "node:os";
import { posix, win32 } from "node:path";

interface UserConfigPathOptions {
  readonly platform?: NodeJS.Platform;
  readonly homeDirectory?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
}

export function defaultBridgeConfigDirectory(options: UserConfigPathOptions = {}): string {
  const targetPlatform = options.platform ?? platform();
  const paths = targetPlatform === "win32" ? win32 : posix;
  const home = options.homeDirectory ?? homedir();
  const environment = options.environment ?? process.env;
  if (targetPlatform === "win32") {
    const local = environment.LOCALAPPDATA;
    if (!local) throw new Error("LOCALAPPDATA is required on Windows");
    return paths.join(local, "VibeCoding");
  }
  if (targetPlatform === "darwin") return paths.join(home, "Library", "Application Support", "VibeCoding");
  return paths.join(environment.XDG_CONFIG_HOME ?? paths.join(home, ".config"), "vibecoding");
}

export function defaultBridgeRuntimeConfigPath(options: UserConfigPathOptions = {}): string {
  const targetPlatform = options.platform ?? platform();
  return (targetPlatform === "win32" ? win32 : posix).join(
    defaultBridgeConfigDirectory(options), "runtime.json",
  );
}

export function defaultBridgeHealthPath(options: UserConfigPathOptions = {}): string {
  const targetPlatform = options.platform ?? platform();
  return (targetPlatform === "win32" ? win32 : posix).join(
    defaultBridgeConfigDirectory(options), "bridge-health.json",
  );
}

export function defaultVoiceRuntimeConfigPath(options: UserConfigPathOptions = {}): string {
  const targetPlatform = options.platform ?? platform();
  return (targetPlatform === "win32" ? win32 : posix).join(
    defaultBridgeConfigDirectory(options), "voice.json",
  );
}

export function defaultVoiceSpoolDirectory(options: UserConfigPathOptions = {}): string {
  const targetPlatform = options.platform ?? platform();
  return (targetPlatform === "win32" ? win32 : posix).join(
    defaultBridgeConfigDirectory(options), "voice-spool",
  );
}

export function defaultClaudeHookRuntimeConfigPath(options: UserConfigPathOptions = {}): string {
  const targetPlatform = options.platform ?? platform();
  return (targetPlatform === "win32" ? win32 : posix).join(
    defaultBridgeConfigDirectory(options), "claude-hook.json",
  );
}

export function defaultDshCompanionRuntimeConfigPath(options: UserConfigPathOptions = {}): string {
  const targetPlatform = options.platform ?? platform();
  return (targetPlatform === "win32" ? win32 : posix).join(
    defaultBridgeConfigDirectory(options), "deepseek-harness-companion.json",
  );
}

export function defaultNotificationHistoryPath(options: UserConfigPathOptions = {}): string {
  const targetPlatform = options.platform ?? platform();
  return (targetPlatform === "win32" ? win32 : posix).join(
    defaultBridgeConfigDirectory(options), "notifications.json",
  );
}

export function defaultBleHelperConfigPath(options: UserConfigPathOptions = {}): string {
  const targetPlatform = options.platform ?? platform();
  return (targetPlatform === "win32" ? win32 : posix).join(
    defaultBridgeConfigDirectory(options), "ble-helper.json",
  );
}
