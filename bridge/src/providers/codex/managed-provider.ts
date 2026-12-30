import { ApprovalBroker } from "../../domain/approval-broker.ts";
import type { SessionState } from "../../domain/session.ts";
import type { WatchCommand } from "../../protocol/watch-command.ts";
import type { ProviderCommandAdapter } from "../../runtime/command-router.ts";
import { logText } from "../../runtime/log-text.ts";
import { createCodexApprovalRouter } from "./app-server-approval-router.ts";
import {
  CodexAppServerClient,
  type CodexAppServerClientOptions,
} from "./app-server-client.ts";

export interface ManagedCodexClient {
  request<T>(method: string, params?: Readonly<Record<string, unknown>>): Promise<T>;
  notify(method: string, params?: Readonly<Record<string, unknown>>): void;
  close?(): void;
}

export interface ManagedCodexProviderOptions extends Omit<CodexAppServerClientOptions, "onServerRequest"> {
  readonly broker?: ApprovalBroker;
  readonly client?: ManagedCodexClient;
}

interface ResumeResult {
  readonly thread: { readonly id: string };
}

interface TurnStartResult {
  readonly turn: { readonly id: string; readonly status: string };
}

function safeText(value: string, name: string, maxLength: number): void {
  if (value.length === 0 || value.length > maxLength || /[\x00\r]/u.test(value)) {
    throw new Error(`Invalid ${name}`);
  }
}

export class ManagedCodexProvider implements ProviderCommandAdapter {
  readonly provider = "codex" as const;
  readonly canResumeObserved = true;
  readonly supportsApprovalAll = true;
  readonly broker: ApprovalBroker;
  readonly #client: ManagedCodexClient;
  readonly #managedThreadIds = new Set<string>();

  constructor(client: ManagedCodexClient, broker: ApprovalBroker) {
    this.#client = client;
    this.broker = broker;
  }

  async initialize(): Promise<void> {
    await this.#client.request("initialize", {
      clientInfo: { name: "stopwatch-vibe-bridge", title: "StopWatch Vibe Bridge", version: "0.0.1" },
      capabilities: { experimentalApi: false },
    });
    this.#client.notify("initialized");
  }

  async resumeSession(threadId: string): Promise<void> {
    safeText(threadId, "Codex threadId", 256);
    const result = await this.#client.request<ResumeResult>("thread/resume", { threadId });
    if (!result || result.thread?.id !== threadId) {
      throw new Error("Codex resumed an unexpected thread");
    }
    this.#managedThreadIds.add(threadId);
  }

  async submitText(threadId: string, text: string): Promise<string> {
    safeText(threadId, "Codex threadId", 256);
    safeText(text, "Codex input", 16_000);
    if (!this.#managedThreadIds.has(threadId)) await this.resumeSession(threadId);
    const result = await this.#client.request<TurnStartResult>("turn/start", {
      threadId,
      input: [{ type: "text", text }],
    });
    if (!result || typeof result.turn?.id !== "string" || result.turn.id.length === 0) {
      throw new Error("Codex did not return a turn id");
    }
    return result.turn.id;
  }

  owns(threadId: string): boolean {
    return this.#managedThreadIds.has(threadId);
  }

  projectOwnership(sessions: readonly SessionState[]): readonly SessionState[] {
    return sessions.map((session) => session.provider === "codex" && this.owns(session.sessionId)
      ? { ...session, ownership: "managed" as const }
      : session);
  }

  async respondApproval(command: Extract<WatchCommand, { readonly action: "approval.respond" }>): Promise<void> {
    if (!this.broker.resolve(command.requestId, command.decision)) {
      throw new Error("Codex approval is no longer pending");
    }
  }

  async interruptTurn(command: Extract<WatchCommand, { readonly action: "turn.interrupt" }>): Promise<void> {
    if (!this.owns(command.target.sessionId)) throw new Error("Codex thread is not managed by this Bridge");
    await this.#client.request("turn/interrupt", {
      threadId: command.target.sessionId,
      turnId: command.turnId,
    });
  }

  close(): void {
    this.broker.close();
    this.#client.close?.();
  }
}

export async function createManagedCodexProvider(
  hostId: string,
  options: ManagedCodexProviderOptions = {},
): Promise<ManagedCodexProvider> {
  const broker = options.broker ?? new ApprovalBroker();
  const client = options.client ?? new CodexAppServerClient({
    executable: options.executable,
    args: options.args,
    requestTimeoutMs: options.requestTimeoutMs,
    onServerRequest: createCodexApprovalRouter(hostId, (request) => broker.request(request), undefined,
      (method) => process.stderr.write(
        `VibeCoding Codex approval declined: ${logText(method, 80)} cannot be shown whole on the Watch\n`)),
  });
  const provider = new ManagedCodexProvider(client, broker);
  await provider.initialize();
  return provider;
}
