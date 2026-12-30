import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { posix, win32 } from "node:path";
import { createInterface } from "node:readline";

type JsonObject = Readonly<Record<string, unknown>>;
type JsonRpcId = string | number;

export interface CodexServerRequest {
  readonly id: JsonRpcId;
  readonly method: string;
  readonly params: JsonObject;
}

export type CodexServerRequestHandler = (request: CodexServerRequest) => Promise<JsonObject>;

interface PendingRequest {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface JsonRpcErrorShape {
  readonly code?: unknown;
  readonly message?: unknown;
}

export interface CodexAppServerClientOptions {
  readonly executable?: string;
  readonly args?: readonly string[];
  readonly requestTimeoutMs?: number;
  readonly onServerRequest?: CodexServerRequestHandler;
}

interface CodexExecutableResolutionOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly homeDirectory?: string;
  readonly exists?: (path: string) => boolean;
}

function pathCandidates(
  command: string,
  env: Readonly<Record<string, string | undefined>>,
  targetPlatform: NodeJS.Platform,
): readonly string[] {
  const pathApi = targetPlatform === "win32" ? win32 : posix;
  const extensions = targetPlatform === "win32"
    ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)
    : [""];
  const directories = (env.PATH ?? "").split(pathApi.delimiter).filter(Boolean);
  const orderedExtensions = targetPlatform === "win32"
    ? [
        ...extensions.filter((extension) => /^(?:\.exe|\.com)$/iu.test(extension)),
        ...extensions.filter((extension) => !/^(?:\.exe|\.com)$/iu.test(extension)),
      ]
    : extensions;
  // Node's shell-free spawn cannot execute .bat/.cmd files. Search every PATH
  // directory for native executables before considering script shims.
  return orderedExtensions.flatMap((extension) =>
    directories.map((directory) => pathApi.join(directory, `${command}${extension.toLowerCase()}`))
  );
}

export function resolveCodexExecutable(options: CodexExecutableResolutionOptions = {}): string {
  const env = options.env ?? process.env;
  const explicit = env.VIBECODING_CODEX_EXECUTABLE?.trim();
  if (explicit) return explicit;
  const targetPlatform = options.platform ?? process.platform;
  const exists = options.exists ?? existsSync;
  // On macOS the signed application bundle is the authoritative distribution.
  // Prefer it over user-writable PATH entries unless the operator supplied an
  // explicit absolute override.
  if (targetPlatform === "darwin") {
    const home = options.homeDirectory;
    const candidates = [
      "/Applications/ChatGPT.app/Contents/Resources/codex",
      "/Applications/Codex.app/Contents/Resources/codex",
      ...(home ? [
        posix.join(home, "Applications", "ChatGPT.app", "Contents", "Resources", "codex"),
        posix.join(home, "Applications", "Codex.app", "Contents", "Resources", "codex"),
      ] : []),
    ];
    const bundled = candidates.find(exists);
    if (bundled) return bundled;
  }
  const onPath = pathCandidates("codex", env, targetPlatform).find(exists);
  if (onPath) return onPath;
  return "codex";
}

export class CodexAppServerClient {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #pending = new Map<number, PendingRequest>();
  readonly #requestTimeoutMs: number;
  readonly #onServerRequest?: CodexServerRequestHandler;
  #nextId = 1;
  #closed = false;

  constructor(options: CodexAppServerClientOptions = {}) {
    const executable = options.executable ?? resolveCodexExecutable();
    const args = [...(options.args ?? ["app-server"] )];
    this.#requestTimeoutMs = options.requestTimeoutMs ?? 5_000;
    this.#onServerRequest = options.onServerRequest;
    this.#child = spawn(executable, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });

    const lines = createInterface({ input: this.#child.stdout, crlfDelay: Infinity });
    lines.on("line", (line) => this.#onLine(line));
    this.#child.once("error", (error) => this.#failAll(error));
    this.#child.once("exit", (code, signal) => {
      if (!this.#closed) this.#failAll(new Error(`Codex App Server exited (${code ?? signal ?? "unknown"})`));
    });
    // Stderr can contain local paths and configuration details. Do not forward it
    // to a Surface or ordinary logs; drain it only to avoid child-process backpressure.
    this.#child.stderr.resume();
  }

  async request<T>(method: string, params: JsonObject = {}): Promise<T> {
    if (this.#closed) throw new Error("Codex App Server client is closed");
    const id = this.#nextId++;
    const payload = { id, method, params };
    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`Codex App Server request timed out: ${method}`));
      }, this.#requestTimeoutMs);
      this.#pending.set(id, { resolve: (value) => resolve(value as T), reject, timer });
      this.#child.stdin.write(`${JSON.stringify(payload)}\n`, (error) => {
        if (!error) return;
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(error);
      });
    });
  }

  notify(method: string, params?: JsonObject): void {
    if (this.#closed) throw new Error("Codex App Server client is closed");
    const payload = params === undefined ? { method } : { method, params };
    this.#child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#failAll(new Error("Codex App Server client closed"));
    this.#child.stdin.end();
    this.#child.kill("SIGTERM");
  }

  #onLine(line: string): void {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if ((typeof message.id === "number" || typeof message.id === "string") && typeof message.method === "string") {
      void this.#handleServerRequest(message.id, message.method, message.params);
      return;
    }
    if (typeof message.id !== "number") return;
    const pending = this.#pending.get(message.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.#pending.delete(message.id);
    if (message.error !== undefined) {
      const rpcError = message.error as JsonRpcErrorShape;
      pending.reject(new Error(`Codex App Server error ${String(rpcError.code ?? "")}: ${String(rpcError.message ?? "unknown")}`));
      return;
    }
    pending.resolve(message.result);
  }

  async #handleServerRequest(id: JsonRpcId, method: string, params: unknown): Promise<void> {
    if (!this.#onServerRequest) {
      this.#writeServerError(id, -32601, "No Bridge handler registered");
      return;
    }
    try {
      const result = await this.#onServerRequest({
        id,
        method,
        params: typeof params === "object" && params !== null ? params as JsonObject : {},
      });
      this.#child.stdin.write(`${JSON.stringify({ id, result })}\n`);
    } catch {
      // Do not return exception text: it may include commands, paths, or secrets.
      this.#writeServerError(id, -32000, "Bridge rejected server request");
    }
  }

  #writeServerError(id: JsonRpcId, code: number, message: string): void {
    this.#child.stdin.write(`${JSON.stringify({ id, error: { code, message } })}\n`);
  }

  #failAll(error: Error): void {
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.#pending.clear();
  }
}

export async function interruptCodexTurn(
  client: CodexAppServerClient,
  threadId: string,
  turnId: string,
): Promise<void> {
  await client.request("turn/interrupt", { threadId, turnId });
}

interface ThreadListResult {
  readonly data: readonly unknown[];
  readonly nextCursor?: string | null;
}

export interface CodexReadOnlyProbeResult {
  readonly reachable: true;
  readonly sampledThreadCount: number;
  readonly hasMore: boolean;
}

export async function probeCodexAppServerReadOnly(
  options: CodexAppServerClientOptions = {},
): Promise<CodexReadOnlyProbeResult> {
  const client = new CodexAppServerClient(options);
  try {
    await client.request("initialize", {
      clientInfo: { name: "stopwatch-vibe-bridge", title: "StopWatch Vibe Bridge", version: "0.0.1" },
      capabilities: { experimentalApi: false },
    });
    client.notify("initialized");
    const list = await client.request<ThreadListResult>("thread/list", {
      limit: 1,
      useStateDbOnly: true,
      sourceKinds: ["cli", "vscode", "appServer"],
    });
    return {
      reachable: true,
      sampledThreadCount: Array.isArray(list.data) ? list.data.length : 0,
      hasMore: typeof list.nextCursor === "string",
    };
  } finally {
    client.close();
  }
}
