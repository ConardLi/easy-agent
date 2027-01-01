/** The dispatch boundary belongs to the live session, including children it launches. */
import { AsyncLocalStorage } from "node:async_hooks";

import type { NotificationBatch } from "../state/notificationStore.js";
import type { TurnDeadline } from "./turnDeadline.js";

export interface ProgressStep {
  id: string;
  name: string;
  state: "queued" | "checking" | "running" | "completed" | "failed" | "denied" | "cancelled" | "interrupted";
}

export interface SessionProgress {
  turnId: string | null;
  state: "idle" | "running" | "paused" | "cancelling" | "cancelled" | "completed" | "failed";
  models: number;
  background: number;
  waiting: ("permission" | "plan_approval" | "question")[];
  completed: number;
  /** Active calls and the latest 32 settled calls. Never includes input or output. */
  steps: ProgressStep[];
}

type Call = { id: string; name: string };
const dispatch = new AsyncLocalStorage<Dispatch>();
export function currentDispatch(): Dispatch | undefined {
  return dispatch.getStore();
}

/** Capture the generation at launch. Even a late child cannot join a newer turn after cancellation. */
class Dispatch {
  readonly generation: number;
  /** One explicit user input authorizes checking one selected connection. */
  modelSetupAttempted = false;
  constructor(
    private readonly owner: SessionControl,
    readonly deadline?: TurnDeadline,
    readonly notificationBatch?: NotificationBatch,
  ) {
    this.generation = owner.generation;
  }

  get revoked(): boolean {
    return this.owner.generation !== this.generation;
  }
  get cancelled(): boolean {
    return this.revoked || this.deadline?.expired === true;
  }
  get paused(): boolean {
    return !this.cancelled && this.owner.paused;
  }

  wait(signal?: AbortSignal): Promise<void> {
    return this.owner.wait(signal, this.deadline);
  }

  model(change: 1 | -1): void {
    if (!this.cancelled || change < 0) this.owner.model(change);
  }

  queue(calls: Call[]): void {
    if (!this.cancelled) this.owner.queue(calls);
  }

  step(call: Call, state: ProgressStep["state"]): void {
    this.owner.step(call, state);
  }
}

export class SessionControl {
  generation = 0;
  stopped = false;
  paused = false;
  #turnId: string | null = null;
  #state: SessionProgress["state"] = "idle";
  #models = 0;
  #completed = 0;
  #active = new Map<Call, ProgressStep>();
  #recent: ProgressStep[] = [];
  #waiters = new Set<() => void>();

  constructor(private readonly changed: () => void) {}

  run<T>(turnId: string, fn: () => T, deadline?: TurnDeadline, batch?: NotificationBatch): T {
    this.stopped = false;
    this.#turnId = turnId;
    this.#state = "running";
    this.#completed = 0;
    this.#recent = [];
    return dispatch.run(new Dispatch(this, deadline, batch), fn);
  }

  finish(state: "completed" | "cancelled" | "failed"): void {
    this.#state = this.stopped ? "cancelled" : state;
    this.changed();
  }

  snapshot(waiting: SessionProgress["waiting"], background: number): SessionProgress {
    return {
      turnId: this.#turnId,
      state: this.paused ? "paused" : background && !this.stopped ? "running" : this.#state,
      waiting,
      background,
      models: this.#models,
      completed: this.#completed,
      steps: [...this.#recent, ...this.#active.values()].map((step) => ({ ...step })),
    };
  }

  model(change: number): void {
    this.#models = Math.max(0, this.#models + change);
    this.changed();
  }

  queue(calls: Call[]): void {
    for (const call of calls) this.#active.set(call, { id: call.id, name: call.name, state: "queued" });
    this.changed();
  }

  step(call: Call, state: ProgressStep["state"]): void {
    const step = this.#active.get(call);
    if (!step || step.state === state) return;
    step.state = state;
    if (state !== "checking" && state !== "running" && state !== "queued") {
      this.#active.delete(call);
      if (state === "completed") this.#completed++;
      this.#recent.push(step);
      if (this.#recent.length > 32) this.#recent.shift();
    }
    this.changed();
  }

  pause(): void {
    if (this.paused || this.stopped) return;
    this.paused = true;
    this.changed();
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    for (const wake of this.#waiters) wake();
    this.changed();
  }

  cancel(busy: boolean): void {
    this.generation++;
    this.stopped = true;
    this.#state = busy ? "cancelling" : "cancelled";
    for (const [call, step] of this.#active) {
      if (step.state !== "running") this.step(call, "cancelled");
    }
    this.resume();
    this.changed();
  }

  wait(signal?: AbortSignal, deadline?: TurnDeadline): Promise<void> {
    return new Promise((resolve) => {
      let release: (() => void) | undefined;
      const wake = () => {
        release?.();
        signal?.removeEventListener("abort", wake);
        this.#waiters.delete(wake);
        resolve();
      };
      this.#waiters.add(wake);
      signal?.addEventListener("abort", wake, { once: true });
      if (!this.paused || signal?.aborted) wake();
      else release = deadline?.onExpiry(wake);
    });
  }
}
