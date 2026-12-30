import { createHash } from "node:crypto";
import { TextDecoder } from "node:util";
import type { WatchCommand } from "../../protocol/watch-command.ts";
import type { WatchCommandResult } from "../../service/watch-exchange-service.ts";
import { projectWatchQuestion } from "../../ui/watch-question.ts";
import type { WatchQuestionPrompt, WatchTaskRow } from "../../../../shared/watch-ui/model.ts";
import { authenticatedCompanionExchange, deriveCompanionAuthKey, DshCompanionAuthError } from "./companion-auth.ts";
import type { DshCompanionClientOptions } from "./companion-client.ts";

// Additive Companion wire contract (GET /v1/questions, POST /v1/questions/respond).
// A Companion without these endpoints answers an unsigned 404 before it looks at
// the authentication: the Bridge then stops asking for a while and the Watch
// simply keeps showing the task as needing attention.

export interface DshQuestionOption { readonly label: string; readonly description?: string }
export interface DshQuestionSpec {
  readonly id: string;
  readonly question: string;
  readonly header?: string;
  readonly detail?: string;
  readonly multiSelect: boolean;
  readonly options: readonly DshQuestionOption[];
}
export interface DshQuestionObservation {
  readonly observationId: string;
  readonly requestId: string;
  readonly sessionId: string;
  readonly rendererId: string;
  readonly generation: number;
  readonly expiresAt: string;
  readonly kind: "question" | "plan-review";
  readonly answerable: boolean;
  readonly questions: readonly DshQuestionSpec[];
  readonly context: string;
}
export interface DshQuestionAnswer { readonly id: string; readonly selected: readonly string[] }

/** The Companion has no question endpoints (older than the contract). */
export class DshQuestionUnsupportedError extends Error {
  constructor() { super("DSH Companion does not support questions"); this.name = "DshQuestionUnsupportedError"; }
}
/** The Companion refused the answer, e.g. the question changed or was already answered. */
export class DshQuestionRejectedError extends Error {
  readonly code: string;
  constructor(code: string) { super(`DSH question rejected (${code})`); this.name = "DshQuestionRejectedError"; this.code = code; }
}

export interface DshQuestionTransport {
  observe(sessionId: string): Promise<DshQuestionObservation | null>;
  respond(observation: DshQuestionObservation, commandId: string, answers: readonly DshQuestionAnswer[]): Promise<void>;
}

type Row = Record<string, unknown>;
const SESSION = /^(?:session-)?[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const MAX_RESPONSE_BYTES = 32 * 1024;
const MAX_OBSERVATION_LIFETIME_MS = 31_000;
function row(value: unknown): value is Row { return !!value && typeof value === "object" && !Array.isArray(value); }
function scalar(value: unknown, max = 128): value is string {
  return typeof value === "string" && value.length > 0 && Buffer.byteLength(value, "utf8") <= max && !/[\x00\r\n]/u.test(value);
}
function key(value: unknown): value is string { return scalar(value) && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(value); }

/** Lenient: a malformed question list makes the observation unanswerable, never invisible. */
function parseQuestions(value: unknown): DshQuestionSpec[] | null {
  if (!Array.isArray(value) || value.length > 16) return null;
  const questions: DshQuestionSpec[] = [];
  for (const entry of value) {
    if (!row(entry) || typeof entry.id !== "string" || !entry.id || typeof entry.question !== "string" ||
        typeof entry.multiSelect !== "boolean" || !Array.isArray(entry.options) || entry.options.length > 32 ||
        (entry.header !== undefined && typeof entry.header !== "string") ||
        (entry.detail !== undefined && typeof entry.detail !== "string")) return null;
    const options: DshQuestionOption[] = [];
    for (const option of entry.options) {
      if (!row(option) || typeof option.label !== "string" || !option.label ||
          (option.description !== undefined && typeof option.description !== "string")) return null;
      options.push({ label: option.label, ...(typeof option.description === "string" ? { description: option.description } : {}) });
    }
    questions.push({ id: entry.id, question: entry.question, multiSelect: entry.multiSelect, options,
      ...(typeof entry.header === "string" ? { header: entry.header } : {}),
      ...(typeof entry.detail === "string" ? { detail: entry.detail } : {}) });
  }
  return questions;
}

export function parseDshQuestionObservation(value: unknown, sessionId: string, now = Date.now()): DshQuestionObservation {
  const expiresAt = row(value) && typeof value.expiresAt === "string" ? Date.parse(value.expiresAt) : Number.NaN;
  if (!row(value) || value.sessionId !== sessionId ||
      ![value.observationId, value.rendererId].every((field) => key(field)) ||
      // The request id reaches the Watch; one too long for the device field
      // makes the question unanswerable at projection, not unobservable here.
      !(scalar(value.requestId, 1_024) && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(value.requestId)) ||
      !Number.isSafeInteger(value.generation) || Number(value.generation) < 0 ||
      !Number.isFinite(expiresAt) || expiresAt <= now || expiresAt > now + MAX_OBSERVATION_LIFETIME_MS ||
      (value.kind !== "question" && value.kind !== "plan-review") || typeof value.answerable !== "boolean" ||
      typeof value.context !== "string" || !value.context.length || Buffer.byteLength(value.context, "utf8") > 16 * 1024) {
    throw new Error("Invalid DSH question observation");
  }
  const questions = parseQuestions(value.questions);
  return {
    observationId: value.observationId as string,
    requestId: value.requestId as string,
    sessionId,
    rendererId: value.rendererId as string,
    generation: value.generation as number,
    expiresAt: value.expiresAt as string,
    kind: value.kind,
    answerable: questions !== null && value.answerable,
    questions: questions ?? [],
    context: value.context,
  };
}

export class DshQuestionClient implements DshQuestionTransport {
  readonly #port: number;
  /** HMAC key derived from the token; the token itself is not kept and never sent. */
  readonly #key: Buffer;
  constructor(options: DshCompanionClientOptions) {
    if (!Number.isInteger(options.port) || options.port < 1024 || options.port > 65535) {
      throw new Error("Invalid DSH question transport config");
    }
    try { this.#key = deriveCompanionAuthKey(options.token); }
    catch { throw new Error("Invalid DSH question transport config"); }
    this.#port = options.port;
  }
  async #exchange(path: string, body?: Row): Promise<Row> {
    const bytes = body ? Buffer.from(JSON.stringify(body), "utf8") : undefined;
    if (bytes && bytes.length > 24 * 1024) throw new Error("DSH question request is oversized");
    let statusCode: number;
    let raw: Buffer;
    try {
      // Mutually authenticated like approvals: an answer is sent only to a
      // server that proved the token, and only a response it signed is believed.
      const response = await authenticatedCompanionExchange({ port: this.#port, key: this.#key,
        method: body ? "POST" : "GET", path, timeoutMs: 2_500, maxResponseBytes: MAX_RESPONSE_BYTES,
        ...(bytes ? { body: bytes } : {}),
        messages: { timedOut: "DSH question request timed out", oversized: "DSH question response is oversized",
          aborted: "DSH question response aborted" } });
      statusCode = response.status;
      raw = response.body;
    } catch (error) {
      // A Companion without the question routes answers 404 before it checks
      // the authentication, so that answer is unsigned.
      if (error instanceof DshCompanionAuthError && error.failure === "response_unverified" && error.httpStatus === 404) {
        throw new DshQuestionUnsupportedError();
      }
      throw error;
    }
    let result: unknown = null;
    try { result = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)); } catch { result = null; }
    const protocol = row(result) && result.protocolVersion === "2" ? result : null;
    // An old Companion has no route at all. A new one that answers with a
    // protocol body is speaking the contract, whatever the HTTP status.
    if (statusCode === 404 && !protocol) throw new DshQuestionUnsupportedError();
    if (!protocol) throw new Error(`DSH questions unavailable (${statusCode})`);
    if (protocol.status === "rejected") {
      const error = row(protocol.error) && key(protocol.error.code) ? protocol.error.code : "rejected";
      throw new DshQuestionRejectedError(error);
    }
    if (statusCode !== 200 || protocol.status !== "ok") throw new Error(`DSH questions unavailable (${statusCode})`);
    return protocol;
  }
  async observe(sessionId: string): Promise<DshQuestionObservation | null> {
    if (!SESSION.test(sessionId)) throw new Error("Invalid DSH question task");
    const result = await this.#exchange(`/v1/questions?sessionId=${encodeURIComponent(sessionId)}`);
    // Only an explicit empty list is "no question": the adapter withdraws a
    // shown question on it, so a body that omits the list is a failed read.
    const questions = result.questions;
    if (result.sessionId !== sessionId || !Array.isArray(questions) || questions.length > 1) {
      throw new Error("DSH question task confirmation mismatch");
    }
    return questions.length ? parseDshQuestionObservation(questions[0], sessionId) : null;
  }
  async respond(observation: DshQuestionObservation, commandId: string, answers: readonly DshQuestionAnswer[]): Promise<void> {
    if (!key(commandId) || !answers.length) throw new Error("Invalid DSH question answer");
    const result = await this.#exchange("/v1/questions/respond", {
      observationId: observation.observationId, requestId: observation.requestId, sessionId: observation.sessionId,
      rendererId: observation.rendererId, generation: observation.generation, expiresAt: observation.expiresAt,
      context: observation.context, protocolVersion: "2", commandId,
      answers: answers.map((answer) => ({ id: answer.id, selected: [...answer.selected] })),
    });
    if (result.sessionId !== observation.sessionId ||
        (result.commandId !== undefined && result.commandId !== commandId)) {
      throw new Error("DSH question receipt identity mismatch");
    }
  }
}

function signature(observation: DshQuestionObservation): string {
  return createHash("sha256").update(JSON.stringify([observation.sessionId, observation.requestId,
    observation.rendererId, observation.generation, observation.context])).digest("hex");
}

interface Held {
  observation: DshQuestionObservation;
  signature: string;
  firstSeenAt: number;
  lastSeenAt: number;
  misses: number;
  /** When the current run of absences began; null while the question is confirmed. */
  missingSince: number | null;
  /** Re-observe before answering: the last answer attempt failed. */
  refresh: boolean;
  title: string;
  updatedAt: string;
}

interface Desired { readonly title: string; readonly updatedAt: string }

export interface DshQuestionAdapterOptions {
  readonly now?: () => number;
  readonly pollIntervalMs?: number;
  readonly log?: (line: string) => void;
  /** Called after the question the Watch would be shown changed. */
  readonly onChange?: () => void;
}

/** Consecutive definitive absences before a shown question is withdrawn. */
const MISSES_TO_DROP = 2;
/**
 * Two absences only withdraw a question once they span this long, unless the
 * second one is the Companion itself answering an explicit empty list. Two
 * listings 400 ms apart can share one stale Desktop state.
 */
const ABSENCE_CONFIRM_MS = 1_500;
/** A question nobody has confirmed for this long is withdrawn even without a definitive absence. */
const UNCONFIRMED_DROP_MS = 30_000;
const UNSUPPORTED_BACKOFF_MS = 60_000;
const MAX_FAILURE_BACKOFF_MS = 30_000;
/** Re-observe before answering when the held observation expires within this margin. */
const EXPIRY_MARGIN_MS = 2_000;

type QuestionAnswerCommand = Extract<WatchCommand, { readonly action: "question.answer" }>;

export class DshQuestionAdapter {
  readonly #hostId: string;
  readonly #client: DshQuestionTransport;
  readonly #now: () => number;
  readonly #pollIntervalMs: number;
  readonly #log: (line: string) => void;
  readonly #onChange: () => void;
  readonly #held = new Map<string, Held>();
  #desired = new Map<string, Desired>();
  readonly #observing = new Set<string>();
  readonly #inflight = new Map<string, Promise<void>>();
  /** Sessions that started waiting at the last syncTasks and have no observation yet. */
  #fresh: string[] = [];
  readonly #answering = new Set<string>();
  readonly #failures = new Map<string, { count: number; retryAt: number }>();
  readonly #answered = new Set<string>();
  #unsupportedUntil = 0;
  #reportedUnsupported = false;
  #timer: NodeJS.Timeout | null = null;
  #closed = false;

  constructor(hostId: string, client: DshQuestionTransport, options: DshQuestionAdapterOptions = {}) {
    if (!scalar(hostId, 96)) throw new Error("Invalid DSH question host");
    this.#hostId = hostId; this.#client = client;
    this.#now = options.now ?? Date.now;
    this.#pollIntervalMs = options.pollIntervalMs ?? 1_000;
    this.#log = options.log ?? ((line) => { try { process.stderr.write(`${line}\n`); } catch { /* diagnostics only */ } });
    const onChange = options.onChange;
    this.#onChange = () => { try { onChange?.(); } catch { /* notification only */ } };
  }

  start(): void {
    if (this.#closed || this.#timer) return;
    this.#timer = setInterval(() => this.#poll(), this.#pollIntervalMs); this.#timer.unref();
  }

  close(): void {
    this.#closed = true;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    this.#held.clear(); this.#desired.clear();
  }

  /** Called with every successful DSH discovery: only sessions waiting on a question are polled. */
  syncTasks(tasks: readonly WatchTaskRow[]): void {
    if (this.#closed) return;
    const next = new Map<string, Desired>();
    for (const task of tasks) {
      if (next.size >= 16) break;
      if (task.provider === "dsh" && task.hostId === this.#hostId && task.status === "attention" &&
          task.attentionKind === "question" && SESSION.test(task.sessionId)) {
        next.set(task.sessionId, { title: task.title, updatedAt: task.updatedAt });
      }
    }
    for (const [sessionId, held] of this.#held) {
      const desired = next.get(sessionId);
      if (desired) { held.title = desired.title; held.updatedAt = desired.updatedAt; }
      else if (!this.#answering.has(sessionId)) {
        this.#miss(sessionId, "listing");
        // The listing says the session stopped waiting. Confirm it with one
        // direct read now: an explicitly empty read is the second absence, so
        // the Watch drops the question this round instead of one discovery
        // later. A failed read is not an absence (#recordFailure).
        if (this.#held.has(sessionId)) void this.observeSession(sessionId).catch(() => undefined);
      }
    }
    for (const sessionId of this.#failures.keys()) if (!next.has(sessionId)) this.#failures.delete(sessionId);
    this.#fresh = [...next.keys()].filter((sessionId) => !this.#desired.has(sessionId) && !this.#held.has(sessionId));
    this.#desired = next;
    this.#poll();
  }

  #poll(): void {
    if (this.#closed) return;
    const now = this.#now();
    for (const [sessionId, held] of this.#held) {
      if (!this.#answering.has(sessionId) && now - held.lastSeenAt >= UNCONFIRMED_DROP_MS) {
        this.#held.delete(sessionId);
        this.#onChange();
      }
    }
    if (now < this.#unsupportedUntil) return;
    for (const sessionId of this.#desired.keys()) {
      if (this.#observing.size >= 4) break;
      const failure = this.#failures.get(sessionId);
      if (this.#observing.has(sessionId) || (failure && failure.retryAt > now)) continue;
      void this.observeSession(sessionId).catch(() => undefined);
    }
  }

  /**
   * Bounded wait for the first read of sessions that just started waiting on a
   * question (as of the last syncTasks). Without it the task row reached the
   * Watch one snapshot before its question did. Gives up at the deadline; the
   * question then simply follows in a later snapshot.
   */
  async settleNewQuestions(timeoutMs = 300): Promise<void> {
    const pending = this.#fresh.flatMap((sessionId) => {
      const running = this.#inflight.get(sessionId);
      return running ? [running] : [];
    });
    this.#fresh = [];
    if (!pending.length || timeoutMs <= 0) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled(pending),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); timer.unref(); }),
    ]);
    clearTimeout(timer);
  }

  observeSession(sessionId: string): Promise<void> {
    const running = this.#inflight.get(sessionId);
    if (running) return running;
    const started = this.#observeOnce(sessionId).finally(() => {
      if (this.#inflight.get(sessionId) === started) this.#inflight.delete(sessionId);
    });
    this.#inflight.set(sessionId, started);
    return started;
  }

  async #observeOnce(sessionId: string): Promise<void> {
    if (this.#closed || this.#observing.has(sessionId) || !SESSION.test(sessionId)) return;
    if (this.#now() < this.#unsupportedUntil) return;
    this.#observing.add(sessionId);
    try {
      const observation = await this.#client.observe(sessionId);
      if (this.#closed) return;
      this.#failures.delete(sessionId);
      if (this.#reportedUnsupported) {
        this.#reportedUnsupported = false;
        this.#log("VibeCoding DSH questions: Companion question endpoint available");
      }
      if (!this.#answering.has(sessionId)) this.#reconcile(sessionId, observation);
    } catch (error) {
      this.#recordFailure(sessionId, error);
    } finally {
      this.#observing.delete(sessionId);
    }
  }

  #recordFailure(sessionId: string, error: unknown): void {
    const now = this.#now();
    if (error instanceof DshQuestionUnsupportedError) {
      this.#unsupportedUntil = now + UNSUPPORTED_BACKOFF_MS;
      if (!this.#reportedUnsupported) {
        this.#reportedUnsupported = true;
        this.#log("VibeCoding DSH questions unavailable: Companion has no question endpoint; answer on the desktop");
      }
      return;
    }
    // A failed read is not evidence the question went away: keep showing it
    // and let the unconfirmed-age rule withdraw it if failures persist.
    const count = (this.#failures.get(sessionId)?.count ?? 0) + 1;
    this.#failures.set(sessionId, { count: Math.min(count, 16),
      retryAt: now + Math.min(MAX_FAILURE_BACKOFF_MS, 1_000 * 2 ** (Math.min(count, 16) - 1)) });
  }

  /**
   * One piece of absence evidence. `empty-read` is the Companion explicitly
   * answering an empty list; `listing` is discovery no longer listing the
   * session as waiting (or a read that returned an already-answered question).
   */
  #miss(sessionId: string, evidence: "listing" | "empty-read"): void {
    const held = this.#held.get(sessionId);
    if (!held) return;
    const now = this.#now();
    held.misses += 1;
    held.missingSince ??= now;
    if (held.misses >= MISSES_TO_DROP &&
        (evidence === "empty-read" || now - held.missingSince >= ABSENCE_CONFIRM_MS)) {
      this.#held.delete(sessionId);
      this.#onChange();
    }
  }

  #reconcile(sessionId: string, observation: DshQuestionObservation | null): void {
    if (!observation) { this.#miss(sessionId, "empty-read"); return; }
    const hash = signature(observation);
    if (this.#answered.has(hash)) { this.#miss(sessionId, "listing"); return; }
    const now = this.#now();
    const held = this.#held.get(sessionId);
    if (held && held.observation.requestId === observation.requestId) {
      const changed = held.signature !== hash;
      Object.assign(held, { observation, signature: hash, lastSeenAt: now, misses: 0, missingSince: null,
        refresh: false });
      if (changed) this.#onChange();
      return;
    }
    const desired = this.#desired.get(sessionId);
    this.#held.set(sessionId, { observation, signature: hash, firstSeenAt: now, lastSeenAt: now, misses: 0,
      missingSince: null, refresh: false, title: desired?.title ?? "", updatedAt: desired?.updatedAt ?? new Date(now).toISOString() });
    this.#onChange();
  }

  #prompt(held: Held): WatchQuestionPrompt {
    return projectWatchQuestion(held.observation, { hostId: this.#hostId, title: held.title });
  }

  /** The one question the Watch shows: the most recently active waiting session. */
  current(): WatchQuestionPrompt | null {
    let best: Held | null = null;
    for (const held of this.#held.values()) {
      if (!best) { best = held; continue; }
      const order = (Date.parse(held.updatedAt) || held.firstSeenAt) - (Date.parse(best.updatedAt) || best.firstSeenAt);
      if (order > 0 || (order === 0 && held.observation.sessionId < best.observation.sessionId)) best = held;
    }
    return best ? this.#prompt(best) : null;
  }

  async answerQuestion(command: QuestionAnswerCommand): Promise<WatchCommandResult> {
    const sessionId = command.target.sessionId;
    if (command.target.provider !== "dsh" || command.target.hostId !== this.#hostId) {
      return { status: "rejected", reason: "invalid_command" };
    }
    const held = this.#held.get(sessionId);
    if (this.#closed || !held || this.#answering.has(sessionId)) return { status: "rejected", reason: "stale" };
    // The wire id carries a hash of the projected content, so this also refuses
    // an answer to a question whose content changed under the same Companion id.
    const prompt = this.#prompt(held);
    if (prompt.requestId !== command.requestId) return { status: "rejected", reason: "stale" };
    if (!prompt.answerable || !prompt.items || !answersFit(command.answers, prompt.items)) {
      return { status: "rejected", reason: "invalid_command" };
    }
    this.#answering.add(sessionId);
    try {
      let observation = held.observation;
      if (held.refresh || Date.parse(observation.expiresAt) - this.#now() < EXPIRY_MARGIN_MS) {
        const fresh = await this.#client.observe(sessionId);
        // The Watch answered what it was shown. Bind the indexes to that exact
        // question: same request, same context, same projected choices.
        if (!fresh || fresh.requestId !== observation.requestId || fresh.context !== observation.context ||
            projectWatchQuestion(fresh, { hostId: this.#hostId, title: held.title }).requestId !== prompt.requestId) {
          this.#answering.delete(sessionId);
          this.#reconcile(sessionId, fresh);
          return { status: "rejected", reason: "stale" };
        }
        observation = fresh;
        Object.assign(held, { observation, signature: signature(fresh), lastSeenAt: this.#now(), misses: 0,
          missingSince: null, refresh: false });
      }
      const answers = observation.questions.slice(0, prompt.items.length).map((question, index) => ({
        id: question.id,
        selected: command.answers[index]!.map((choice) => question.options[choice]!.label),
      }));
      await this.#client.respond(observation, command.commandId, answers);
      this.#answered.add(signature(observation));
      if (this.#answered.size > 128) this.#answered.delete(this.#answered.values().next().value!);
      this.#held.delete(sessionId);
      this.#onChange();
      return { status: "accepted" };
    } catch (error) {
      // Kept on screen: the Companion binds every answer to the observation
      // identity, so a retry of an answer that did land is refused there, not
      // applied twice. The next attempt re-observes first.
      held.refresh = true;
      if (error instanceof DshQuestionUnsupportedError) {
        this.#recordFailure(sessionId, error);
        return { status: "rejected", reason: "unsupported" };
      }
      if (error instanceof DshQuestionRejectedError) return { status: "rejected", reason: "stale" };
      return { status: "rejected", reason: "provider_unavailable" };
    } finally {
      this.#answering.delete(sessionId);
    }
  }
}

function answersFit(answers: readonly (readonly number[])[], items: NonNullable<WatchQuestionPrompt["items"]>): boolean {
  return answers.length === items.length && answers.every((choices, index) => {
    const item = items[index]!;
    return choices.length >= 1 && choices.length <= (item.multi ? item.options.length : 1) &&
      new Set(choices).size === choices.length &&
      choices.every((choice) => Number.isSafeInteger(choice) && choice >= 0 && choice < item.options.length);
  });
}
