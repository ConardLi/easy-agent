/**
 * In-process hooks an SDK caller adds to a runtime (`eagent/sdk/experimental`).
 *
 * `defineHook()` validates a definition and returns a handle; the runtime
 * created with `hooks: [handle]` calls the function for each event of that
 * kind in its sessions. The function runs in this Node process as trusted
 * code, after the fact: it gets a frozen copy of the event, and nothing it
 * does or throws changes a request, a permission decision, a compaction, or
 * a session's result. Shell hooks in the settings files are separate and
 * keep working as before.
 */

import {
  installLifecycleHooks,
  LIFECYCLE_EVENTS,
  type LifecycleEventBase,
  type LifecycleEventName,
  type LifecycleEvents,
  type RuntimeLifecycleHook,
} from "../hooks/lifecycle.js";
import { AgentSdkError } from "./errors.js";
import type { RuntimeLogger } from "./types.js";

export type {
  CompactionAfterEvent,
  CompactionBeforeEvent,
  CompactionTrigger,
  LifecycleAgent as HookAgent,
  LifecycleEventBase as HookEventBase,
  LifecycleEventName as HookEventName,
  LifecycleEvents as HookEvents,
  PermissionDecidedEvent,
  RequestAfterEvent,
  RequestBeforeEvent,
  SessionEndEvent,
} from "../hooks/lifecycle.js";

/** What a hook's `run` receives besides the event. */
export interface HookContext {
  /** Aborted when the hook's time runs out or the runtime is disposed. */
  readonly signal: AbortSignal;
}

export interface HookDefinition<E extends LifecycleEventName = LifecycleEventName> {
  /** Lowercase letters, digits, and `-`, starting with a letter; at most 64 characters; unique in the runtime. */
  id: string;
  event: E;
  /** Milliseconds `run` may take before the runtime stops waiting for it. Default 5,000, at most 60,000. */
  timeoutMs?: number;
  /** Observe one event. The event is frozen; a thrown error is logged and changes nothing. */
  run(event: Readonly<LifecycleEvents[E]>, context: HookContext): void | Promise<void>;
}

/** A validated hook, to pass in `createAgentRuntime({ hooks })`. */
export interface DefinedHook<E extends LifecycleEventName = LifecycleEventName> {
  readonly id: string;
  readonly event: E;
  readonly timeoutMs: number;
}

interface Definition {
  id: string;
  event: LifecycleEventName;
  timeoutMs: number;
  run: (event: LifecycleEventBase, context: HookContext) => unknown;
}

const definitions = new WeakMap<DefinedHook, Definition>();

const ID = /^[a-z][a-z0-9-]{0,63}$/;
const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_TIMEOUT_MS = 60_000;
const DEFINITION_KEYS = new Set(["id", "event", "timeoutMs", "run"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Validate a hook and return its handle. Throws an `AgentSdkError` with code
 * `hook` that lists every problem: the id, the event, the timeout, or the
 * `run` function.
 */
export function defineHook<E extends LifecycleEventName>(definition: HookDefinition<E>): DefinedHook<E> {
  const raw: Record<string, unknown> = isPlainObject(definition) ? { ...definition } : {};
  const label = typeof raw.id === "string" && raw.id ? `hook "${raw.id}"` : "hook";
  const problems: string[] = [];
  if (!isPlainObject(definition)) problems.push("the definition must be an object");
  for (const key of Object.keys(raw)) {
    if (!DEFINITION_KEYS.has(key)) problems.push(`unknown field "${key}"`);
  }
  if (typeof raw.id !== "string" || !ID.test(raw.id)) {
    problems.push("id must start with a lowercase letter and use at most 64 lowercase letters, digits, or hyphens");
  }
  if (typeof raw.event !== "string" || !LIFECYCLE_EVENTS.includes(raw.event as LifecycleEventName)) {
    problems.push(`event must be one of ${LIFECYCLE_EVENTS.join(", ")}`);
  }
  const timeoutMs = raw.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!(Number.isSafeInteger(timeoutMs) && Number(timeoutMs) > 0 && Number(timeoutMs) <= MAX_TIMEOUT_MS)) {
    problems.push(`timeoutMs must be a positive integer of at most ${MAX_TIMEOUT_MS}`);
  }
  if (typeof raw.run !== "function") problems.push("run must be a function");
  if (problems.length > 0) throw new AgentSdkError("hook", `Invalid ${label}: ${problems.join("; ")}.`);

  const stored: Definition = {
    id: raw.id as string,
    event: raw.event as LifecycleEventName,
    timeoutMs: timeoutMs as number,
    run: raw.run as Definition["run"],
  };
  const handle = Object.freeze({ id: stored.id, event: stored.event as E, timeoutMs: stored.timeoutMs });
  definitions.set(handle, stored);
  return handle;
}

/**
 * @internal Install the hooks of `createAgentRuntime({ hooks })` in the
 * runtime being created. Fails with code `hook` for a value `defineHook()`
 * did not return and for two hooks with one id.
 */
export function registerDefinedHooks(hooks: readonly DefinedHook[], logger: RuntimeLogger): void {
  if (!Array.isArray(hooks)) throw new AgentSdkError("hook", "AgentRuntimeOptions.hooks must be an array.");
  const ids = new Set<string>();
  const runtimeHooks = hooks.map((handle, index): RuntimeLifecycleHook => {
    const definition = definitions.get(handle);
    if (!definition)
      throw new AgentSdkError("hook", `AgentRuntimeOptions.hooks[${index}] was not created by defineHook().`);
    if (ids.has(definition.id)) throw new AgentSdkError("hook", `Two hooks have the id "${definition.id}".`);
    ids.add(definition.id);
    return Object.freeze({
      id: definition.id,
      event: definition.event,
      timeoutMs: definition.timeoutMs,
      run: (event: LifecycleEventBase, signal: AbortSignal) => definition.run(event, Object.freeze({ signal })),
    });
  });
  installLifecycleHooks(runtimeHooks, { warn: (message) => logger.warn(message) });
}

/** @internal The id and event of a hook handle, or undefined for a value `defineHook()` did not return. */
export function definedHookOf(handle: unknown): { id: string; event: LifecycleEventName } | undefined {
  const definition = handle !== null && typeof handle === "object" ? definitions.get(handle as DefinedHook) : undefined;
  return definition ? { id: definition.id, event: definition.event } : undefined;
}

/**
 * @internal The runtime hook of a handle under another id (a plugin's hooks
 * are namespaced); its signal also fires with `signal`.
 */
export function buildDefinedHook(
  handle: unknown,
  options: { id: string; signal: AbortSignal },
): RuntimeLifecycleHook | undefined {
  const definition = handle !== null && typeof handle === "object" ? definitions.get(handle as DefinedHook) : undefined;
  if (!definition) return undefined;
  return Object.freeze({
    id: options.id,
    event: definition.event,
    timeoutMs: definition.timeoutMs,
    run: (event: LifecycleEventBase, signal: AbortSignal) =>
      definition.run(event, Object.freeze({ signal: AbortSignal.any([signal, options.signal]) })),
  });
}
