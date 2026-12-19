/**
 * Workspace state shared by a runtime's sessions. Async work keeps its owner
 * even after that runtime closes. Standalone scripts use a process scope.
 * Unscoped legacy callers use the runtime when exactly one is live; with
 * several, they get the process scope rather than an arbitrary runtime.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

export interface RuntimeScope {
  readonly id: string;
  readonly signal: AbortSignal;
}

class Scope implements RuntimeScope {
  readonly values = new Map<symbol, unknown>();
  readonly cleanups = new Set<() => void | Promise<void>>();
  readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  disposed = false;
  disposal?: Promise<void>;
  constructor(readonly id: string) {}
}

const storage = new AsyncLocalStorage<Scope>();
const processScope = new Scope("process");
/** Live runtimes that unscoped callers may fall back to, in creation order. */
const candidates = new Set<Scope>();

export function createRuntimeScope(): RuntimeScope {
  return new Scope(randomUUID());
}

function checked(scope: RuntimeScope): Scope {
  if (!(scope instanceof Scope)) throw new TypeError("Not a scope created by createRuntimeScope().");
  return scope;
}

function fallback(): Scope {
  if (candidates.size !== 1) return processScope;
  return candidates.values().next().value!;
}

export function currentRuntimeScope(): RuntimeScope {
  return storage.getStore() ?? fallback();
}

/** Whether the caller runs inside an explicit runtime scope (not the fallback). */
export function insideRuntimeScope(): boolean {
  return storage.getStore() !== undefined;
}

/** The scope standalone scripts and the command line use before any runtime starts. */
export function processRuntimeScope(): RuntimeScope {
  return processScope;
}

/**
 * Compatibility for direct module callers: while `scope` is the only live
 * runtime, unscoped work uses it. Scoped work never consults this. Disposal
 * removes the scope again.
 */
export function addDefaultRuntimeScope(scope: RuntimeScope): void {
  const owner = checked(scope);
  if (owner !== processScope && !owner.disposed) candidates.add(owner);
}

export function runInRuntimeScope<T>(scope: RuntimeScope, fn: () => T): T {
  return storage.run(checked(scope), fn);
}

/** Event emitters may invoke callbacks in another scope. Capture the owner explicitly. */
export function bindRuntimeScope<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const scope = currentRuntimeScope();
  return (...args) => runInRuntimeScope(scope, () => fn(...args));
}

/** Public module entry points capture the caller's owner before their first await. */
export function withRuntimeScope<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  return (...args) => runInRuntimeScope(currentRuntimeScope(), () => fn(...args));
}

export function runtimeScopeClosed(): boolean {
  return currentRuntimeScope().signal.aborted;
}

/**
 * Each module owns a typed cell. Disposed scopes return fresh empty defaults,
 * without storing them, so late reads cannot reach a subsequent runtime.
 */
export function defineRuntimeState<T>(
  name: string,
  init: () => T,
  dispose?: (value: T) => void | Promise<void>,
): () => T {
  const key = Symbol(name);
  return () => {
    const scope = checked(currentRuntimeScope());
    if (scope.disposed || (scope.signal.aborted && !scope.values.has(key))) return init();
    if (!scope.values.has(key)) {
      const value = init();
      scope.values.set(key, value);
      if (dispose) scope.cleanups.add(() => dispose(value));
    }
    return scope.values.get(key) as T;
  };
}

/** Abort new work before releasing resources. Repeated disposal joins the same cleanup. */
export function disposeRuntimeScope(owner: RuntimeScope): Promise<void> {
  const scope = checked(owner);
  if (scope.disposal) return scope.disposal;
  scope.disposal = runInRuntimeScope(scope, async () => {
    // Unscoped callers stop reaching a runtime as soon as it starts closing.
    candidates.delete(scope);
    scope.controller.abort();
    const results = await Promise.allSettled([...scope.cleanups].map(async (cleanup) => cleanup()));
    scope.cleanups.clear();
    scope.values.clear();
    scope.disposed = true;
    candidates.delete(scope);
    const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
    if (errors.length) throw new AggregateError(errors, "Runtime resource cleanup failed.");
  });
  return scope.disposal;
}
