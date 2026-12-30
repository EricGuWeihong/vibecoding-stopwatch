import { CODEX_APP_SERVER_CAPABILITIES } from "./domain/capabilities.ts";
import { projectDisplayState, type SessionState } from "./domain/session.ts";
import { capabilitiesFromClaudeProbe, probeClaudeCli } from "./providers/claude/cli-capability.ts";

const now = new Date().toISOString();
const sessions: readonly SessionState[] = [
  {
    hostId: "macbook-air",
    provider: "codex",
    sessionId: "codex-m0",
    ownership: "managed",
    connectivity: "online",
    execution: "running",
    outcome: "none",
    attention: "none",
    delivery: "accepted",
    updatedAt: now,
  },
  {
    hostId: "windows-11",
    provider: "claude",
    sessionId: "claude-m0",
    ownership: "managed",
    connectivity: "online",
    execution: "waiting",
    outcome: "none",
    attention: "needs_approval",
    delivery: "accepted",
    updatedAt: now,
  },
];

const output = {
  protocolVersion: "0.1.0-m0",
  providers: [CODEX_APP_SERVER_CAPABILITIES, capabilitiesFromClaudeProbe(probeClaudeCli())],
  sessions: sessions.map((session) => ({ ...session, displayState: projectDisplayState(session) })),
};

process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
