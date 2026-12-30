import { request } from "node:http";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { loadClaudePermissionHookConfig } from "./permission-hook-config.ts";
import { defaultClaudeHookRuntimeConfigPath } from "../../runtime/user-config-paths.ts";

async function readStdin(maxBytes = 64 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.byteLength;
    if (total > maxBytes) throw new Error("Claude Hook input exceeds its size limit");
    chunks.push(buffer);
  }
  if (total === 0) throw new Error("Claude Hook input is empty");
  const body = Buffer.concat(chunks, total);
  JSON.parse(body.toString("utf8"));
  return body;
}

async function post(port: number, token: string, body: Buffer): Promise<string> {
  return await new Promise<string>((resolveValue, reject) => {
    const outgoing = request({
      host: "127.0.0.1", port, path: "/v1/claude/permission", method: "POST",
      timeout: 10 * 60 * 1_000,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "content-length": body.byteLength },
    }, (response) => {
      let output = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        output += chunk;
        if (output.length > 64 * 1024) response.destroy(new Error("Claude Hook output exceeds its size limit"));
      });
      response.on("end", () => {
        if (response.statusCode !== 200) { reject(new Error("Bridge rejected Claude Hook request")); return; }
        try { JSON.parse(output); resolveValue(output); } catch { reject(new Error("Bridge returned invalid Claude Hook JSON")); }
      });
    });
    outgoing.once("timeout", () => outgoing.destroy(new Error("Claude Hook approval timed out")));
    outgoing.once("error", reject);
    outgoing.end(body);
  });
}

export async function main(): Promise<void> {
  const configPath = process.env.VIBECODING_CLAUDE_HOOK_CONFIG?.trim() || defaultClaudeHookRuntimeConfigPath();
  const config = await loadClaudePermissionHookConfig(configPath);
  if (!config) throw new Error("Claude Hook is not configured");
  process.stdout.write(await post(config.port, config.token, await readStdin()));
}

const entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (import.meta.url === entry) {
  main().catch((error) => {
    process.stderr.write(`VibeCoding Claude Hook failed: ${error instanceof Error ? error.message : "unknown error"}\n`);
    process.exitCode = 1;
  });
}
