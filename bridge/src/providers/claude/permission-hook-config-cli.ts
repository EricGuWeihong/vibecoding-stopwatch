import { randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { atomicPrivateWrite } from "../../runtime/device-registry.ts";
import { defaultBridgeConfigDirectory } from "../../runtime/user-config-paths.ts";
import { parseClaudePermissionHookConfig } from "./permission-hook-config.ts";

interface Options { readonly configDirectory: string; readonly port: number }

export function buildClaudePermissionHookSettings(
  nodeExecutable = process.execPath,
  clientPath = fileURLToPath(new URL("./permission-hook-client.ts", import.meta.url)),
): object {
  return {
    hooks: {
      PermissionRequest: [{
        matcher: "*",
        hooks: [{
          type: "command",
          command: nodeExecutable,
          args: [clientPath],
          timeout: 600,
        }],
      }],
    },
  };
}

function parseArguments(argv: readonly string[]): Options {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (!key?.startsWith("--") || value === undefined || value.startsWith("--") || values.has(key) ||
        (key !== "--port" && key !== "--config-dir")) throw new Error(`Invalid Claude Hook argument ${key ?? ""}`);
    values.set(key, value);
  }
  const port = Number(values.get("--port") ?? "9444");
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Invalid Claude Hook port");
  return { configDirectory: resolve(values.get("--config-dir") ?? defaultBridgeConfigDirectory()), port };
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    process.stdout.write("Usage: bridge:claude-hook-config [--port 9444] [--config-dir PATH]\n");
    return;
  }
  const options = parseArguments(argv);
  const tokenPath = join(options.configDirectory, "claude-hook-token");
  const configPath = join(options.configDirectory, "claude-hook.json");
  const token = randomBytes(32).toString("base64url");
  await atomicPrivateWrite(tokenPath, `${token}\n`);
  const config = parseClaudePermissionHookConfig({
    version: 1, enabled: true, port: options.port, tokenPath,
  });
  await atomicPrivateWrite(configPath, `${JSON.stringify(config, null, 2)}\n`);
  process.stdout.write(`Claude Hook config saved: ${configPath}\n`);
  process.stdout.write("Merge this object into ~/.claude/settings.json (Windows: %USERPROFILE%\\.claude\\settings.json):\n");
  process.stdout.write(`${JSON.stringify(buildClaudePermissionHookSettings(), null, 2)}\n`);
  process.stdout.write("Then restart Bridge and Claude; run /hooks in Claude to verify PermissionRequest.\n");
}

export const claudePermissionHookConfigCliTest = { parseArguments };

const entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (import.meta.url === entry) {
  main().catch((error) => {
    process.stderr.write(`VibeCoding Claude Hook setup failed: ${error instanceof Error ? error.message : "unknown error"}\n`);
    process.exitCode = 1;
  });
}
