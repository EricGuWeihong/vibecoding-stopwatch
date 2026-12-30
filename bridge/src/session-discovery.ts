import type { ProviderSessionDiscovery } from "./providers/discovery.ts";
import { discoverClaudeCliSessions, type ProcessRunner } from "./providers/claude/session-discovery.ts";
import { discoverCodexAppServerSessions } from "./providers/codex/session-discovery.ts";
import type { DshCompanionClient } from "./providers/dsh/companion-client.ts";
import { discoverDshProviderSessions } from "./providers/dsh/provider-discovery.ts";
import type { SessionState } from "./domain/session.ts";
import type { WatchTaskRow } from "../../shared/watch-ui/model.ts";

export interface SessionDiscoverySnapshot {
  readonly sampledAt: string;
  readonly providers: readonly ProviderSessionDiscovery[];
  readonly sessions: readonly SessionState[];
  readonly tasks: readonly WatchTaskRow[];
}

function snapshotFromProviders(
  providers: readonly ProviderSessionDiscovery[],
  sampledAt = new Date().toISOString(),
): SessionDiscoverySnapshot {
  return {
    sampledAt,
    providers,
    sessions: providers.flatMap((provider) => provider.sessions),
    tasks: providers.flatMap((provider) => provider.tasks),
  };
}

export async function discoverLocalDshSessions(
  hostId: string,
  options: {
    readonly sampledAt?: string;
    readonly dshCompanion: Pick<DshCompanionClient, "health" | "sessions">;
  },
): Promise<SessionDiscoverySnapshot> {
  const dsh = await discoverDshProviderSessions(hostId, {
    companion: options.dshCompanion,
  });
  return snapshotFromProviders([dsh], options.sampledAt);
}

export async function discoverLocalSessions(
  hostId: string,
  options: {
    readonly claudeExecutable?: string;
    readonly claudeRunner?: ProcessRunner;
    readonly sampledAt?: string;
    readonly dshCompanion?: Pick<DshCompanionClient, "health" | "sessions">;
  } = {},
): Promise<SessionDiscoverySnapshot> {
  const [codex, claude, dsh] = await Promise.all([
    discoverCodexAppServerSessions(hostId),
    discoverClaudeCliSessions(hostId, {
      executable: options.claudeExecutable,
      runner: options.claudeRunner,
    }),
    options.dshCompanion
      ? discoverDshProviderSessions(hostId, {
          companion: options.dshCompanion,
        })
      : Promise.resolve({ provider: "dsh" as const, available: false, sessions: [], tasks: [],
          skippedCount: 0, reason: "provider_error" as const }),
  ]);
  return snapshotFromProviders([codex, claude, dsh], options.sampledAt);
}
