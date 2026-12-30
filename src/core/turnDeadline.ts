/** Monotonic, per submission, including queue time and any plan follow-ups.
 * Background jobs can outlive send(), so each owner releases its own callback. */
export class TurnDeadline {
  readonly #end: number;
  readonly #listeners = new Set<() => void>();
  #timer?: ReturnType<typeof setTimeout>;
  #warned = false;

  constructor(
    readonly timeoutMs: number,
    private readonly clock = () => performance.now(),
  ) {
    this.#end = clock() + timeoutMs;
  }

  get remainingMs(): number {
    return Math.max(0, Math.ceil(this.#end - this.clock()));
  }

  get expired(): boolean {
    return this.remainingMs === 0;
  }

  get message(): string {
    return `Time limit of ${this.timeoutMs} ms reached. Check any changes already made before retrying.`;
  }

  /** A hint is advisory. Do not insert it on unrelated or unlimited turns. */
  takeReminder(): string | undefined {
    const remaining = this.remainingMs;
    if (this.#warned || !remaining || remaining > this.timeoutMs * 0.3) return;
    this.#warned = true;
    return `At this point less than ${Math.floor(remaining / 1000) + 1}s remain in this turn. Prioritize the requested result and required checks over optional exploration. Report unfinished work accurately.`;
  }

  onExpiry(stop: () => void): () => void {
    if (this.expired) {
      stop();
      return () => {};
    }
    this.#listeners.add(stop);
    this.#arm();
    return () => {
      this.#listeners.delete(stop);
      if (!this.#listeners.size) {
        clearTimeout(this.#timer);
        this.#timer = undefined;
      }
    };
  }

  #arm(): void {
    if (this.#timer || !this.#listeners.size) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      if (!this.expired) return this.#arm();
      for (const stop of this.#listeners) stop();
      this.#listeners.clear();
    }, this.remainingMs);
  }
}
