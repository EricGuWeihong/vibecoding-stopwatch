interface ReplayEntry<T> {
  fingerprint: string
  createdAt: number
  completed: boolean
  value: Promise<T>
}

export type ReplayResult<T> =
  | { kind: 'fresh'; value: T }
  | { kind: 'replay'; value: T }
  | { kind: 'conflict'; previous: T }
  | { kind: 'capacity' }

export class IdempotencyStore<T> {
  readonly #entries = new Map<string, ReplayEntry<T>>()

  constructor(
    private readonly maximumEntries: number,
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  async run(commandId: string, fingerprint: string, execute: () => Promise<T>): Promise<ReplayResult<T>> {
    this.#prune()

    const existing = this.#entries.get(commandId)
    if (existing !== undefined) {
      const previous = await existing.value
      return existing.fingerprint === fingerprint
        ? { kind: 'replay', value: previous }
        : { kind: 'conflict', previous }
    }

    if (!this.#makeRoom()) return { kind: 'capacity' }

    const entry: ReplayEntry<T> = {
      fingerprint,
      createdAt: this.now(),
      completed: false,
      value: Promise.resolve().then(execute),
    }
    this.#entries.set(commandId, entry)

    try {
      return { kind: 'fresh', value: await entry.value }
    } finally {
      entry.completed = true
    }
  }

  #prune(): void {
    const cutoff = this.now() - this.ttlMs
    for (const [commandId, entry] of this.#entries) {
      if (entry.completed && entry.createdAt <= cutoff) this.#entries.delete(commandId)
    }
  }

  #makeRoom(): boolean {
    while (this.#entries.size >= this.maximumEntries) {
      const completed = [...this.#entries.entries()].find(([, entry]) => entry.completed)
      if (completed === undefined) return false
      this.#entries.delete(completed[0])
    }
    return true
  }
}
