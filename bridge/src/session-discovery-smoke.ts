import { discoverLocalSessions } from "./session-discovery.ts";

const hostId = process.env.VIBECODING_HOST_ID?.trim() || "local-host";
const snapshot = await discoverLocalSessions(hostId);
process.stdout.write(`${JSON.stringify({
  sampledAt: snapshot.sampledAt,
  providers: snapshot.providers.map((provider) => ({
    provider: provider.provider,
    available: provider.available,
    sessionCount: provider.sessions.length,
    taskCount: provider.tasks.length,
    skippedCount: provider.skippedCount,
    reason: provider.reason ?? null,
  })),
})}\n`);
