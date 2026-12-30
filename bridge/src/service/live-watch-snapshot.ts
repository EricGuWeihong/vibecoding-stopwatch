import type { DiscoveredCodexPet } from "../config/codex-pet-profile.ts";
import type { ApprovalRequest } from "../domain/approval.ts";
import { discoverSelectedCodexPet } from "../config/codex-pet-profile.ts";
import { DEFAULT_WATCH_PET_PROFILES } from "../config/watch-profile.ts";
import type { CodexAppServerClientOptions } from "../providers/codex/app-server-client.ts";
import type { CodexAccountUsageProjection } from "../providers/codex/account-usage.ts";
import { discoverCodexAccountUsage } from "../providers/codex/account-usage.ts";
import type { ClaudeAccountUsageProjection } from "../providers/claude/account-usage.ts";
import { discoverClaudeAccountUsage } from "../providers/claude/account-usage.ts";
import type { SessionDiscoverySnapshot } from "../session-discovery.ts";
import { discoverLocalSessions } from "../session-discovery.ts";
import type { WatchDataSnapshot } from "../../../shared/watch-ui/snapshot.ts";
import { projectWatchDataSnapshot } from "../ui/watch-data-snapshot.ts";
import type { WatchNotificationRow, WatchQuestionPrompt } from "../../../shared/watch-ui/model.ts";
import { canonicalizeBridgeJson } from "../protocol/bridge-envelope.ts";
import type { WatchActiveWindow } from "../../../shared/watch-ui/snapshot.ts";
import type { ProviderId } from "../domain/session.ts";
import type { ProviderQuotaProjection } from "../ui/watch-ui-projector.ts";
import { projectSpendRails, type DailySpend, type SpendThresholds } from "../usage/daily-spend.ts";
import { logText } from "../runtime/log-text.ts";

export interface LiveWatchSnapshotSourceOptions {
  readonly hostId?: string;
  readonly cacheTtlMs?: number;
  readonly codexOptions?: CodexAppServerClientOptions;
  readonly now?: () => number;
  readonly discoverSessions?: (hostId: string) => Promise<SessionDiscoverySnapshot>;
  /** Fast DSH-only discovery. It must never include Codex or Claude rows. */
  readonly discoverDshSessions?: (hostId: string) => Promise<SessionDiscoverySnapshot>;
  readonly dshCacheTtlMs?: number;
  readonly discoverQuota?: (options: CodexAppServerClientOptions) => Promise<CodexAccountUsageProjection>;
  readonly discoverClaudeQuota?: () => Promise<ClaudeAccountUsageProjection>;
  readonly discoverPet?: () => Promise<DiscoveredCodexPet | null>;
  readonly getApproval?: () => ApprovalRequest | null;
  /** Local and cheap like getApproval: read on every load, never on a discovery cadence. */
  readonly getQuestion?: () => WatchQuestionPrompt | null;
  readonly allowApproveAll?: (approval: ApprovalRequest) => boolean;
  readonly projectSessions?: (sessions: readonly SessionState[]) => readonly SessionState[];
  readonly getNotifications?: (nowIso: string) => readonly WatchNotificationRow[];
  /** Must be synchronous: snapshot latency is the dominant cause of Watch stalls. */
  readonly getActiveWindow?: () => WatchActiveWindow | null;
  /** Providers that can accept dictated text, so the Watch never offers one that cannot. */
  readonly inputTargets?: readonly string[];
  /**
   * Estimated spend per local day for providers without a subscription quota.
   * Runs on its own slow cadence, never on the Watch's request path. A provider
   * missing from the result keeps its previous figures; a rejected promise keeps all.
   */
  readonly discoverSpend?: () => Promise<Partial<Record<ProviderId, DailySpend>>>;
  readonly spendIntervalMs?: number;
  readonly spendThresholds?: SpendThresholds;
  /**
   * Background cadence (after start()) for DSH discovery and for folding the
   * current approval/question into the cache, while a Watch polled within the
   * last minute. Slower when no Watch has asked for a while.
   */
  readonly backgroundIntervalMs?: number;
  readonly idleBackgroundIntervalMs?: number;
  /**
   * Called (deferred, coalesced) after an urgent part of what load() would
   * serve changed - see `urgentVersion`. Other changes wait for the regular poll.
   */
  readonly onChange?: () => void;
  /**
   * How long an answered question/approval keeps its task row out of attention
   * at least. It is held further until the provider was discovered again after
   * the command (bounded by `commandSuppressMs + SUPPRESSION_HARD_CAP_EXTRA_MS`).
   */
  readonly commandSuppressMs?: number;
}

type SuppressedKind = "question" | "approval";

interface Suppression {
  readonly until: number;
  readonly kinds: ReadonlySet<SuppressedKind>;
  readonly provider: string;
  /** When the latest command for this session was accepted. */
  readonly commandAt: number;
}

interface ReadNotice {
  readonly provider: string;
  readonly updatedAt: string;
}

function sessionKey(provider: string, sessionId: string): string {
  return `${provider}\u0000${sessionId}`;
}

const ACTIVE_WATCH_MS = 60_000;
/**
 * A suppression whose provider never gets rediscovered (its discovery keeps
 * failing) still ends this long after its minimum: a real wait must not stay
 * hidden indefinitely.
 */
const SUPPRESSION_HARD_CAP_EXTRA_MS = 25_000;

/**
 * What warrants waking a Watch at once: approvals, questions, each task's
 * status and attention kind (which also covers an unread completion appearing
 * or being read). Titles, timestamps, the active window and quotas are not
 * urgent; the regular poll delivers them.
 */
function urgentFingerprint(snapshot: WatchDataSnapshot): string {
  return canonicalizeBridgeJson({
    approval: snapshot.approval ?? null,
    question: snapshot.question ?? null,
    tasks: snapshot.tasks.map((task) => `${task.id}\u0000${task.status}\u0000${task.attentionKind ?? ""}`).sort(),
  });
}

interface SpendState {
  readonly fingerprint: string;
  readonly changedAt: string;
  readonly spend: DailySpend;
  readonly readAt: number;
}

export class LiveWatchSnapshotSource {
  readonly #hostId: string;
  readonly #cacheTtlMs: number;
  readonly #codexOptions: CodexAppServerClientOptions;
  readonly #now: () => number;
  readonly #discoverSessions: (hostId: string) => Promise<SessionDiscoverySnapshot>;
  readonly #discoverDshSessions: ((hostId: string) => Promise<SessionDiscoverySnapshot>) | null;
  readonly #dshCacheTtlMs: number;
  readonly #discoverQuota: (options: CodexAppServerClientOptions) => Promise<CodexAccountUsageProjection>;
  readonly #discoverClaudeQuota: () => Promise<ClaudeAccountUsageProjection>;
  readonly #discoverPet: () => Promise<DiscoveredCodexPet | null>;
  readonly #getApproval: () => ApprovalRequest | null;
  readonly #getQuestion: () => WatchQuestionPrompt | null;
  readonly #allowApproveAll: (approval: ApprovalRequest) => boolean;
  readonly #projectSessions: (sessions: readonly SessionState[]) => readonly SessionState[];
  readonly #getNotifications: (nowIso: string) => readonly WatchNotificationRow[];
  readonly #getActiveWindow: () => WatchActiveWindow | null;
  readonly #inputTargets: readonly string[];
  readonly #discoverSpend: (() => Promise<Partial<Record<ProviderId, DailySpend>>>) | null;
  readonly #spendIntervalMs: number;
  readonly #spendThresholds: SpendThresholds | undefined;
  readonly #spend = new Map<ProviderId, SpendState>();
  #spendCheckedAt = Number.NEGATIVE_INFINITY;
  #spendLastSuccessAt = 0;
  #pendingSpend: Promise<void> | null = null;
  #pending: Promise<WatchDataSnapshot> | null = null;
  #pendingDsh: Promise<WatchDataSnapshot> | null = null;
  #refreshSuspensions = 0;
  #cachedSnapshot: WatchDataSnapshot | null = null;
  #cachedAt = 0;
  #dshCachedAt = 0;
  #dshRetryAt = 0;
  #dshFailureCount = 0;
  #verifiedCodexQuota: CodexAccountUsageProjection | null = null;
  #verifiedClaudeQuota: ClaudeAccountUsageProjection | null = null;
  #claudeQuotaCheckedAt = 0;
  #codexQuotaCheckedAt = 0;
  #verifiedCodexPet: DiscoveredCodexPet | null = null;
  #lastDiscovery: SessionDiscoverySnapshot | null = null;
  readonly #reportedDegradations = new Set<string>();
  readonly #backgroundIntervalMs: number;
  readonly #idleBackgroundIntervalMs: number;
  readonly #onChange: (() => void) | null;
  readonly #commandSuppressMs: number;
  #timer: ReturnType<typeof setInterval> | null = null;
  #lastLoadAt = Number.NEGATIVE_INFINITY;
  #lastBackgroundAt = Number.NEGATIVE_INFINITY;
  #version = 0;
  #fingerprint = "";
  #urgentVersion = 0;
  #urgentFingerprint = "";
  #changeScheduled = false;
  readonly #suppressed = new Map<string, Suppression>();
  readonly #readNotices = new Map<string, ReadNotice>();
  /** Per provider: when the newest discovery that found it available was sampled. */
  readonly #sampledAt = new Map<string, number>();
  /** When the in-flight full refresh called session discovery; null before it does. */
  #pendingSampleAt: number | null = null;
  /** A full refresh sampled no earlier than this is still owed (set while one older is in flight). */
  #refreshOwedSince: number | null = null;

  constructor(options: LiveWatchSnapshotSourceOptions = {}) {
    this.#hostId = options.hostId ?? process.env.VIBECODING_HOST_ID ?? "local-host";
    this.#cacheTtlMs = options.cacheTtlMs ?? 4_000;
    this.#codexOptions = options.codexOptions ?? { requestTimeoutMs: 12_000 };
    this.#now = options.now ?? Date.now;
    this.#discoverSessions = options.discoverSessions ?? discoverLocalSessions;
    this.#discoverDshSessions = options.discoverDshSessions ?? null;
    this.#dshCacheTtlMs = options.dshCacheTtlMs ?? 1_000;
    this.#discoverQuota = options.discoverQuota ?? discoverCodexAccountUsage;
    this.#discoverClaudeQuota = options.discoverClaudeQuota ??
      (() => discoverClaudeAccountUsage({ onDegraded: (reason) => this.#reportDegraded(reason) }));
    this.#discoverPet = options.discoverPet ?? discoverSelectedCodexPet;
    this.#getApproval = options.getApproval ?? (() => null);
    this.#getQuestion = options.getQuestion ?? (() => null);
    this.#allowApproveAll = options.allowApproveAll ?? (() => false);
    this.#projectSessions = options.projectSessions ?? ((sessions) => sessions);
    this.#getNotifications = options.getNotifications ?? (() => []);
    this.#getActiveWindow = options.getActiveWindow ?? (() => null);
    this.#inputTargets = options.inputTargets ?? [];
    this.#discoverSpend = options.discoverSpend ?? null;
    this.#spendIntervalMs = options.spendIntervalMs ?? 5 * 60_000;
    this.#spendThresholds = options.spendThresholds;
    this.#backgroundIntervalMs = options.backgroundIntervalMs ?? 400;
    this.#idleBackgroundIntervalMs = options.idleBackgroundIntervalMs ?? 5_000;
    this.#onChange = options.onChange ?? null;
    this.#commandSuppressMs = options.commandSuppressMs ?? 5_000;
  }

  /**
   * Runs DSH discovery and folds in the current approval/question behind the
   * Watch instead of on its request path, so a change is in the cache (and can
   * ring the doorbell) before the Watch asks. load() then only reads the cache.
   */
  start(): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => this.#background(), this.#backgroundIntervalMs);
    this.#timer.unref?.();
  }

  close(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  /** Advances whenever what load() would serve changes (generatedAt excluded). */
  get version(): number {
    return this.#version;
  }

  /** Advances only when an urgent part of the served snapshot changes (see urgentFingerprint). */
  get urgentVersion(): number {
    return this.#urgentVersion;
  }

  /**
   * Re-evaluate now: a provider reported that its state changed. `refreshDsh`
   * also re-reads the DSH listing (Desktop changed something it lists).
   */
  poke(refreshDsh = false): void {
    this.#foldCurrent();
    if (refreshDsh && this.#timer && this.#refreshSuspensions === 0) this.#maybeStartDsh(true);
  }

  #background(): void {
    const now = this.#now();
    const interval = now - this.#lastLoadAt > ACTIVE_WATCH_MS
      ? this.#idleBackgroundIntervalMs : this.#backgroundIntervalMs;
    if (now - this.#lastBackgroundAt < interval - 5) return;
    this.#lastBackgroundAt = now;
    this.#foldCurrent();
    // Voice holds desktop discovery off, exactly as it did on the request path.
    if (this.#refreshSuspensions === 0) this.#maybeStartDsh(false);
  }

  #maybeStartDsh(force: boolean): void {
    if (!this.#discoverDshSessions || !this.#lastDiscovery || this.#pendingDsh) return;
    const now = this.#now();
    if (!force && now < this.#dshRetryAt) return;
    void this.#startDshRefresh().catch(() => undefined);
  }

  /** Cheap broker state into the cache; never touches discovery. */
  #foldCurrent(): void {
    if (!this.#cachedSnapshot) return;
    this.#setCached(this.#withCurrentQuestion(
      this.#withCurrentApproval(this.#cachedSnapshot, this.#getApproval()), this.#getQuestion()));
  }

  #setCached(snapshot: WatchDataSnapshot): WatchDataSnapshot {
    this.#cachedSnapshot = snapshot;
    const { generatedAt: _generatedAt, ...semantic } = snapshot;
    const fingerprint = canonicalizeBridgeJson(semantic);
    if (fingerprint !== this.#fingerprint) {
      this.#fingerprint = fingerprint;
      this.#version += 1;
      const urgent = urgentFingerprint(snapshot);
      if (urgent === this.#urgentFingerprint) return snapshot;
      this.#urgentFingerprint = urgent;
      this.#urgentVersion += 1;
      // Deferred and coalesced: the caller may be the Watch's own request,
      // which records what it was served only after this returns.
      if (this.#onChange && !this.#changeScheduled) {
        this.#changeScheduled = true;
        setImmediate(() => {
          this.#changeScheduled = false;
          try { this.#onChange?.(); } catch { /* notification only */ }
        });
      }
    }
    return snapshot;
  }

  /**
   * An accepted answer/approval/read. The desktop takes a moment to publish the
   * new state, so the session's row leaves "needs you" here at once, the
   * question/approval is re-read from the brokers, and DSH is re-read now. The
   * rest of the cache (Codex, quotas) stays: clearing it made the next poll
   * wait for seconds of full discovery.
   */
  noteCommandAccepted(command: { readonly action: string; readonly target: { readonly provider: string;
    readonly sessionId: string } }): void {
    const kind: SuppressedKind | null = command.action === "question.answer" ? "question"
      : command.action === "approval.respond" ? "approval" : null;
    const now = this.#now();
    const provider = command.target.provider;
    if (kind) {
      const key = sessionKey(provider, command.target.sessionId);
      const previous = this.#suppressed.get(key);
      const kinds = new Set<SuppressedKind>(previous && !this.#suppressionEnded(previous, now) ? previous.kinds : []);
      kinds.add(kind);
      this.#suppressed.set(key, { until: now + this.#commandSuppressMs, kinds, provider, commandAt: now });
    }
    this.#dshRetryAt = 0;
    this.#republish();
    this.#foldCurrent();
    if (this.#refreshSuspensions === 0) {
      this.#maybeStartDsh(true);
      // Codex and Claude only change in full discovery. Without a sample taken
      // after the command, the suppression would end on its timer alone and
      // the answered row could reappear from the pre-command cache.
      if (provider !== "dsh") this.#requestFreshRefresh(now);
    }
  }

  /**
   * An answered row stays out of attention for at least `commandSuppressMs`,
   * and beyond that until its provider was discovered after the command.
   */
  #suppressionEnded(suppression: Suppression, now: number): boolean {
    if (now < suppression.until) return false;
    if (now >= suppression.until + SUPPRESSION_HARD_CAP_EXTRA_MS) return true;
    return (this.#sampledAt.get(suppression.provider) ?? Number.NEGATIVE_INFINITY) >= suppression.commandAt;
  }

  /** Records which providers a successful discovery sampled, and when. */
  #noteSampled(discovery: SessionDiscoverySnapshot, sampledAt: number, only?: (provider: string) => boolean): void {
    for (const provider of discovery.providers ?? []) {
      if (provider.available && (!only || only(provider.provider))) this.#sampledAt.set(provider.provider, sampledAt);
    }
  }

  /**
   * Starts a full refresh behind the caller unless one that samples no earlier
   * than `since` is already running; if an older one is, another follows it.
   */
  #requestFreshRefresh(since: number): void {
    if (this.#pending) {
      if (this.#pendingSampleAt !== null && this.#pendingSampleAt < since) {
        this.#refreshOwedSince = Math.min(this.#refreshOwedSince ?? since, since);
      }
      return;
    }
    void this.#startRefresh().catch(() => undefined);
  }

  /**
   * The wearer cleared a finished run. Remembered until the session runs again
   * or finishes again (its row's updatedAt moves). False when the Bridge has no
   * such session.
   */
  markNoticeRead(provider: string, sessionId: string): boolean {
    const task = this.#lastDiscovery?.tasks.find((candidate) =>
      candidate.provider === provider && candidate.sessionId === sessionId);
    if (!task) return false;
    if (this.#readNotices.size >= 64) this.#readNotices.delete(this.#readNotices.keys().next().value!);
    this.#readNotices.set(sessionKey(provider, sessionId), { provider, updatedAt: task.updatedAt });
    this.#republish();
    return true;
  }

  /** Re-projects the last discovery with current overrides, keeping its sample time. */
  #republish(): void {
    if (this.#lastDiscovery && this.#cachedSnapshot) this.#publish(this.#lastDiscovery, false);
  }

  /** Answered, approved or read sessions as the Watch should see them right now. */
  #withOverrides(discovery: SessionDiscoverySnapshot): SessionDiscoverySnapshot {
    if (this.#suppressed.size === 0 && this.#readNotices.size === 0) return discovery;
    const now = this.#now();
    for (const [key, suppression] of this.#suppressed) {
      if (this.#suppressionEnded(suppression, now)) this.#suppressed.delete(key);
    }
    const present = new Set<string>();
    const outcome = new Map<string, "running" | "idle">();
    const tasks = discovery.tasks.map((task) => {
      const key = sessionKey(task.provider, task.sessionId);
      present.add(key);
      const read = this.#readNotices.get(key);
      if (read && (task.status === "running" || task.updatedAt !== read.updatedAt)) {
        // Ran or finished again: the next completion is unread.
        this.#readNotices.delete(key);
      } else if (read && task.status === "attention" && task.attentionKind === "completed") {
        const { attentionKind: _kind, ...rest } = task;
        outcome.set(key, "idle");
        return { ...rest, status: "done" as const };
      }
      const suppression = this.#suppressed.get(key);
      if (suppression) {
        if (task.status === "attention" && task.attentionKind &&
            suppression.kinds.has(task.attentionKind as SuppressedKind)) {
          const { attentionKind: _kind, ...rest } = task;
          outcome.set(key, "running");
          return { ...rest, status: "running" as const };
        }
        // The desktop caught up: a later wait in this session must show at once.
        if (task.status !== "attention") this.#suppressed.delete(key);
      }
      return task;
    });
    // Forget a read mark only on evidence the session is gone: its provider was
    // discovered (available) and did not list it. A provider whose discovery
    // failed lists nothing, which says nothing about the session.
    const available = new Set((discovery.providers ?? []).filter((provider) => provider.available)
      .map((provider) => provider.provider as string));
    for (const [key, read] of this.#readNotices) {
      if (!present.has(key) && available.has(read.provider)) this.#readNotices.delete(key);
    }
    if (outcome.size === 0) return discovery;
    const sessions = discovery.sessions.map((session) => {
      const next = outcome.get(sessionKey(session.provider, session.sessionId));
      if (!next) return session;
      return { ...session, attention: "none" as const,
        execution: session.execution === "waiting" ? next : session.execution };
    });
    return { ...discovery, sessions, tasks };
  }

  /**
   * Starts a background spend read when due. Never awaited by load(): reading
   * the DSH ledger and Codex/Claude logs costs real time on the one event loop
   * that also carries voice uploads, so it is also skipped while refresh is suspended.
   */
  #maybeRefreshSpend(): void {
    if (!this.#discoverSpend || this.#pendingSpend || this.#refreshSuspensions > 0) return;
    if (this.#now() - this.#spendCheckedAt < this.#spendIntervalMs) return;
    this.#spendCheckedAt = this.#now();
    this.#pendingSpend = this.#discoverSpend().then((result) => {
      const readAt = this.#now();
      this.#spendLastSuccessAt = readAt;
      let changed = false;
      for (const [provider, spend] of Object.entries(result) as [ProviderId, DailySpend | undefined][]) {
        if (!spend) continue;
        const fingerprint = [...spend.entries()].sort(([a], [b]) => a.localeCompare(b))
          .map(([day, usd]) => `${day}=${usd.toFixed(2)}`).join(",");
        const previous = this.#spend.get(provider);
        // sampledAt only moves when the figures do, so an unchanged read does not
        // change the snapshot revision and resend it to the Watch.
        const changedAt = previous && previous.fingerprint === fingerprint ? previous.changedAt : new Date(readAt).toISOString();
        if (!previous || previous.fingerprint !== fingerprint) changed = true;
        this.#spend.set(provider, { fingerprint, changedAt, spend, readAt });
      }
      // Not into an invalidated cache: that would rebuild it from stale discovery.
      if (changed && this.#lastDiscovery && this.#cachedSnapshot && this.#refreshSuspensions === 0) {
        this.#publish(this.#lastDiscovery);
      }
    }).catch((error: unknown) => {
      this.#reportDegraded(`spend: ${error instanceof Error ? error.message : String(error)}`);
    }).finally(() => {
      this.#pendingSpend = null;
    });
  }

  /** Real subscription quota wins; spend fills in only when both rails are unavailable. */
  #quotaFor(provider: ProviderId, verified: ProviderQuotaProjection | null): ProviderQuotaProjection | undefined {
    const hasRealQuota = verified !== null &&
      (verified.left.mode !== "unavailable" || verified.right.mode !== "unavailable");
    if (hasRealQuota) return verified;
    const state = this.#spend.get(provider);
    if (!state) return verified ?? undefined;
    const now = this.#now();
    const staleMs = now - Math.max(this.#spendLastSuccessAt, state.readAt);
    if (staleMs > 24 * 60 * 60_000) return verified ?? undefined;
    const staleText = staleMs > 30 * 60_000 ? `STALE ${Math.max(1, Math.round(staleMs / 3_600_000))}H` : undefined;
    return projectSpendRails(state.spend, {
      now,
      sampledAt: state.changedAt,
      ...(this.#spendThresholds ? { thresholds: this.#spendThresholds } : {}),
      ...(staleText ? { staleText } : {}),
    });
  }

  /**
   * Reports why a verified quota degraded, once per distinct reason. Without
   * this the Watch silently falls back to a non-numeric arc and the operator has
   * no way to tell an expired grant from a rate limit.
   */
  #reportDegraded(reason: string): void {
    // May quote a remote service's own error text, so it is escaped as well as bounded.
    const bounded = logText(reason, 200);
    if (this.#reportedDegradations.has(bounded)) return;
    if (this.#reportedDegradations.size >= 32) this.#reportedDegradations.clear();
    this.#reportedDegradations.add(bounded);
    process.stderr.write(`VibeCoding usage degraded: ${bounded}\n`);
  }

  get selectedCodexPet(): DiscoveredCodexPet | null {
    return this.#verifiedCodexPet;
  }

  get lastDiscovery(): SessionDiscoverySnapshot | null {
    return this.#lastDiscovery;
  }

  /**
   * Desktop discovery is seconds of largely synchronous work (Codex App Server
   * responses, usage endpoints). Running it during a voice upload stalled the
   * event loop this process shares with the chunk uploads, so it is suspended
   * for the duration. Reference counted: overlapping holders must all release.
   */
  suspendRefresh(): void { this.#refreshSuspensions += 1; }
  resumeRefresh(): void {
    if (this.#refreshSuspensions > 0) this.#refreshSuspensions -= 1;
  }

  async load(): Promise<WatchDataSnapshot> {
    this.#lastLoadAt = this.#now();
    this.#maybeRefreshSpend();
    const approval = this.#getApproval();
    if (this.#cachedSnapshot) {
      // Broker state is local and cheap. Keep it actionable even while voice
      // holds desktop discovery, without rewriting verified tasks or quotas.
      this.#setCached(this.#withCurrentQuestion(
        this.#withCurrentApproval(this.#cachedSnapshot, approval), this.#getQuestion()));
      if (this.#refreshSuspensions > 0) return this.#cachedSnapshot!;
      if (this.#now() - this.#cachedAt >= this.#cacheTtlMs) {
        // Desktop discovery costs seconds (Codex App Server, usage endpoints),
        // and making the Watch wait for it delayed every poll by 2-3s and
        // pushed voice uploads towards their timeouts. Serve what we have and
        // refresh behind the request.
        void this.#startRefresh().catch(() => undefined);
      }
      // With the background loop running, DSH is already current: serve the cache.
      if (!this.#timer && this.#discoverDshSessions && this.#now() >= this.#dshRetryAt &&
          this.#now() - this.#dshCachedAt >= this.#dshCacheTtlMs) {
        // DSH's Companion list is a local loopback call measured in single-digit
        // milliseconds. Awaiting this small provider-only refresh lets the same
        // Watch poll see a new DSH task instead of waiting for Codex discovery
        // and then one additional device poll.
        return await this.#startDshRefresh().catch(() => this.#cachedSnapshot ?? this.#startRefresh());
      }
      return this.#cachedSnapshot!;
    }
    // No verified cache at all: retain the existing initial discovery path.
    return await this.#startRefresh();
  }

  #withCurrentApproval(cached: WatchDataSnapshot, approval: ApprovalRequest | null): WatchDataSnapshot {
    if (!approval && !cached.approval) return cached; // Ordinary idle fastpath.
    // Reuse the wire projection for text bounds and available decisions, but
    // do not reproject cached task/catalog data or advance discovery's TTL.
    const current = projectWatchDataSnapshot({
      generatedAt: cached.generatedAt,
      sessions: [],
      tasks: [],
      approval,
      allowApproveAll: approval ? this.#allowApproveAll(approval) : false,
    }).approval;
    const previous = cached.approval;
    // Request IDs can be reused after resolution. Compare every actionable
    // field so the next queued request never inherits the old routing identity.
    if (previous?.requestId === current?.requestId &&
        previous?.provider === current?.provider &&
        previous?.hostId === current?.hostId &&
        previous?.sessionId === current?.sessionId &&
        previous?.turnId === current?.turnId &&
        previous?.title === current?.title &&
        previous?.detail === current?.detail &&
        previous?.allowApproveAll === current?.allowApproveAll) return cached;
    return { ...cached, approval: current };
  }

  #withCurrentQuestion(cached: WatchDataSnapshot, question: WatchQuestionPrompt | null): WatchDataSnapshot {
    if (!question && !cached.question) return cached;
    if (question && cached.question &&
        canonicalizeBridgeJson(question) === canonicalizeBridgeJson(cached.question)) return cached;
    const { question: _previous, ...rest } = cached;
    return question ? { ...rest, question } : rest;
  }

  #startRefresh(): Promise<WatchDataSnapshot> {
    if (!this.#pending) {
      this.#pendingSampleAt = null;
      this.#pending = this.#refresh().finally(() => {
        this.#pending = null;
        this.#pendingSampleAt = null;
        // A command or invalidation arrived after this refresh had already
        // sampled: what it served predates that, so sample once more.
        if (this.#refreshOwedSince !== null) {
          this.#refreshOwedSince = null;
          if (this.#refreshSuspensions === 0) void this.#startRefresh().catch(() => undefined);
        }
      });
    }
    return this.#pending;
  }

  #startDshRefresh(): Promise<WatchDataSnapshot> {
    if (!this.#pendingDsh) {
      this.#pendingDsh = this.#refreshDsh().finally(() => {
        this.#pendingDsh = null;
      });
    }
    return this.#pendingDsh;
  }

  invalidate(): void {
    this.#cachedSnapshot = null;
    this.#cachedAt = 0;
    this.#dshCachedAt = 0;
    const since = this.#now();
    // Rediscover behind the caller instead of waiting for the next Watch poll
    // to find the cache empty and block on it. Deferred so a load() issued
    // right after this starts (and is served by) the same refresh.
    setImmediate(() => {
      if (this.#refreshSuspensions > 0) return;
      if (!this.#pending && this.#cachedSnapshot) return; // Already rediscovered since.
      this.#requestFreshRefresh(since);
    });
  }

  #mergeDshDiscovery(
    base: SessionDiscoverySnapshot,
    dsh: SessionDiscoverySnapshot,
  ): SessionDiscoverySnapshot {
    const dshProviders = dsh.providers.filter((provider) => provider.provider === "dsh");
    const providers = [
      ...base.providers.filter((provider) => provider.provider !== "dsh"),
      ...dshProviders,
    ];
    return {
      sampledAt: dsh.sampledAt,
      providers,
      sessions: [
        ...base.sessions.filter((session) => session.provider !== "dsh"),
        ...dsh.sessions.filter((session) => session.provider === "dsh"),
      ],
      tasks: [
        ...base.tasks.filter((task) => task.provider !== "dsh"),
        ...dsh.tasks.filter((task) => task.provider === "dsh"),
      ],
    };
  }

  #quotas(): Partial<Record<ProviderId, ProviderQuotaProjection>> | undefined {
    const quotas: Partial<Record<ProviderId, ProviderQuotaProjection>> = {};
    const codex = this.#quotaFor("codex", this.#verifiedCodexQuota);
    const claude = this.#quotaFor("claude", this.#verifiedClaudeQuota);
    const dsh = this.#quotaFor("dsh", null);
    if (codex) quotas.codex = codex;
    if (claude) quotas.claude = claude;
    if (dsh) quotas.dsh = dsh;
    return Object.keys(quotas).length > 0 ? quotas : undefined;
  }

  #publish(discovered: SessionDiscoverySnapshot, project = true): WatchDataSnapshot {
    const discovery = project
      ? { ...discovered, sessions: this.#projectSessions(discovered.sessions) } : discovered;
    this.#lastDiscovery = discovery;
    // Overrides shape only what the Watch sees; lastDiscovery stays as reported.
    const shown = this.#withOverrides(discovery);
    const approval = this.#getApproval();
    const snapshot = projectWatchDataSnapshot({
      generatedAt: discovery.sampledAt,
      sessions: shown.sessions,
      tasks: shown.tasks,
      notifications: this.#getNotifications(discovery.sampledAt),
      approval,
      allowApproveAll: approval ? this.#allowApproveAll(approval) : false,
      question: this.#getQuestion(),
      quotas: this.#quotas(),
      petProfiles: this.#verifiedCodexPet ? {
        codex: this.#verifiedCodexPet.profile,
        claude: DEFAULT_WATCH_PET_PROFILES.claude,
        dsh: DEFAULT_WATCH_PET_PROFILES.dsh,
      } : undefined,
    });
    const activeWindow = this.#getActiveWindow();
    const withWindow = {
      ...snapshot,
      ...(activeWindow ? { activeWindow } : {}),
      ...(this.#inputTargets.length > 0 ? { inputTargets: this.#inputTargets } : {}),
    };
    return this.#setCached(withWindow);
  }

  async #refreshDsh(): Promise<WatchDataSnapshot> {
    if (!this.#discoverDshSessions || !this.#lastDiscovery) {
      return this.#cachedSnapshot ?? await this.#startRefresh();
    }
    const startedAt = this.#now();
    const dsh = await this.#discoverDshSessions(this.#hostId).catch(() => null);
    this.#dshCachedAt = this.#now();
    if (!dsh || !dsh.providers.some((provider) => provider.provider === "dsh" && provider.available)) {
      this.#dshFailureCount = Math.min(this.#dshFailureCount + 1, 6);
      this.#dshRetryAt = this.#dshCachedAt + Math.min(30_000, 1_000 * (2 ** (this.#dshFailureCount - 1)));
      // A transient Desktop/renderer failure must not erase the last confirmed
      // DSH catalog from the Watch. Keep serving it while discovery backs off.
      // The cache may have been invalidated meanwhile: then rediscover.
      return this.#cachedSnapshot ?? await this.#startRefresh();
    }
    this.#dshFailureCount = 0;
    this.#dshRetryAt = 0;
    this.#noteSampled(dsh, startedAt, (provider) => provider === "dsh");
    if (!this.#cachedSnapshot || !this.#lastDiscovery) {
      // Invalidated while DSH was read: publishing here would rebuild the cache
      // from the pre-invalidation full discovery. Let the full refresh do it.
      return this.#cachedSnapshot ?? await this.#startRefresh();
    }
    const snapshot = this.#publish(this.#mergeDshDiscovery(this.#lastDiscovery, dsh));
    const durationMs = this.#dshCachedAt - startedAt;
    if (durationMs >= 100) {
      process.stderr.write(`VibeCoding Snapshot DSH refresh slow: ${durationMs}ms\n`);
    }
    return snapshot;
  }

  async #refresh(): Promise<WatchDataSnapshot> {
    const startedAt = this.#now();
    // Both usage endpoints are remote and slow - measured live, Codex costs ~5s
    // and Claude ~3s through a proxy, against ~0.2s for session discovery. A
    // refresh is forced by every accepted command, so without this the Watch
    // paid seconds for a number that moves by the hour, right after each tap.
    const shouldRefreshClaude = this.#now() - this.#claudeQuotaCheckedAt >= 60_000 ||
      this.#verifiedClaudeQuota === null;
    const shouldRefreshCodex = this.#now() - this.#codexQuotaCheckedAt >= 60_000 ||
      this.#verifiedCodexQuota === null;
    const [freshQuota, freshClaudeQuota, freshPet] = await Promise.all([
      shouldRefreshCodex ? this.#discoverQuota(this.#codexOptions).catch(() => null) : null,
      shouldRefreshClaude ? this.#discoverClaudeQuota().catch(() => null) : null,
      this.#discoverPet().catch(() => null),
    ]);
    if (freshQuota) this.#verifiedCodexQuota = freshQuota;
    if (shouldRefreshCodex) this.#codexQuotaCheckedAt = this.#now();
    if (shouldRefreshClaude) this.#claudeQuotaCheckedAt = this.#now();
    if (freshClaudeQuota) this.#verifiedClaudeQuota = freshClaudeQuota;
    if (freshPet) this.#verifiedCodexPet = freshPet;
    const sampledAt = this.#now();
    this.#pendingSampleAt = sampledAt;
    const discovered = await this.#discoverSessions(this.#hostId);
    // With a separate DSH discovery, this result's DSH part is discarded below.
    this.#noteSampled(discovered, sampledAt,
      this.#discoverDshSessions ? (provider) => provider !== "dsh" : undefined);
    let combined = discovered;
    if (this.#discoverDshSessions) {
      if (this.#lastDiscovery) {
        combined = this.#mergeDshDiscovery(discovered, this.#lastDiscovery);
      } else {
        const dshSampledAt = this.#now();
        const dsh = await this.#discoverDshSessions(this.#hostId).catch(() => null);
        if (dsh) {
          this.#dshCachedAt = this.#now();
          const available = dsh.providers.some((provider) => provider.provider === "dsh" && provider.available);
          if (available) {
            this.#noteSampled(dsh, dshSampledAt, (provider) => provider === "dsh");
            combined = this.#mergeDshDiscovery(discovered, dsh);
            this.#dshFailureCount = 0;
            this.#dshRetryAt = 0;
          } else {
            this.#dshFailureCount = Math.min(this.#dshFailureCount + 1, 6);
            this.#dshRetryAt = this.#dshCachedAt +
              Math.min(30_000, 1_000 * (2 ** (this.#dshFailureCount - 1)));
          }
        }
      }
    }
    const withWindow = this.#publish(combined);
    this.#cachedAt = this.#now();
    const durationMs = this.#cachedAt - startedAt;
    if (durationMs >= 250) {
      process.stderr.write(`VibeCoding Snapshot full refresh: ${durationMs}ms\n`);
    }
    return withWindow;
  }
}
