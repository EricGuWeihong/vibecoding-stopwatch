import { probeCodexAppServerReadOnly } from "./providers/codex/app-server-client.ts";

try {
  const result = await probeCodexAppServerReadOnly();
  process.stdout.write(`${JSON.stringify(result)}\n`);
} catch (error) {
  const message = error instanceof Error ? error.message : "unknown error";
  process.stderr.write(`Codex App Server read-only probe failed: ${message}\n`);
  process.exitCode = 1;
}
