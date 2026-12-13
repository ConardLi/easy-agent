/**
 * In-process lifecycle hooks: functions an SDK caller registers with a
 * runtime (`createAgentRuntime({ hooks })`) to observe model requests,
 * permission decisions, compaction, and the end of a session.
 *
 * Hooks observe; they never take part. An event is a frozen copy made when
 * it happens, and delivery is asynchronous: the code that emits it does not
 * wait, so a hook cannot delay, change, or fail a request, a permission
 * decision, a compaction, or a turn. Events of one session reach the hooks
 * in the order they happened, one event at a time; each hook gets the event
 * after the previous hook has finished or timed out. A hook that throws or
 * times out is logged and skipped. Nothing is emitted while requests are
 * rendered (`renderingRequests()`), and nothing after the runtime is
 * disposed; `dispose()` waits for the events emitted before it.
 *
 * Call sites stay one line: `emitRequestBefore()`, `emitRequestAfter()`,
 * `emitPermissionDecided()`, `beginCompaction()`, `emitLifecycleEvent()`.
 */

import type { MessageParam } from "@anthropic-ai/sdk/resources/messages.js";
import { pluginOffByAgent } from "../harness/resources.js";
import { defineRuntimeState, currentRuntimeScope } from "../state/runtimeScope.js";
import { defineSessionState } from "../state/sessionScope.js";
import { renderingRequests } from "../trace/requestRender.js";
import { recordDecision } from "../trace/decisions.js";
import { currentRequestFrame } from "../trace/requestTrace.js";
import type { PermissionResolution } from "../permissions/types.js";
import type { CompactionTrigger } from "../context/compactionStrategy.js";

export type LifecycleEventName =
  | "request.before"
  | "request.after"
  | "permission.decided"
  | "compaction.before"
  | "compaction.after"
  | "session.end";

export const LIFECYCLE_EVENTS: readonly LifecycleEventName[] = [
  "request.before",
  "request.after",
  "permission.decided",
  "compaction.before",
  "compaction.after",
  "session.end",
];

/** The sub-agent whose work produced an event. */
export interface LifecycleAgent {
  id: string;
  type: string;
}

/** Fields every event has. */
export interface LifecycleEventBase {
  event: LifecycleEventName;
  /** When the event happened (ISO 8601). */
  time: string;
  /** The session whose work produced the event: its own, a sub-agent's, or a background task's. Null outside a session. */
  sessionId: string | null;
  /** Set when a sub-agent did the work. */
  agent?: LifecycleAgent;
}

/** A model request about to go out, as it goes out. Fires once per attempt. */
export interface RequestBeforeEvent extends LifecycleEventBase {
  event: "request.before";
  requestId: string;
  /** 1 for the first attempt; retries of the same request count up. */
  attempt: number;
  /** `main`, `subagent`, `compaction`, `webSearch`, … */
  purpose: string;
  protocol: string;
  model: string;
  /**
   * The request in the Anthropic Messages shape, after cache markers: for the
   * Anthropic protocol the body sent, for other protocols the shape before
   * translation.
   */
  request: {
    system?: unknown;
    tools?: readonly unknown[];
    messages: readonly unknown[];
    params: Readonly<Record<string, unknown>>;
    body?: unknown;
  };
}

/** A model request finished: completed, or failed after its retries. Fires once per request that went out. */
export interface RequestAfterEvent extends LifecycleEventBase {
  event: "request.after";
  requestId: string;
  purpose: string;
  model: string;
  outcome: "completed" | "failed";
  /** Attempts sent, retries included. */
  attempts: number;
  stopReason: string;
  usage: Readonly<Record<string, unknown>>;
  /** For a failed request: the error category (`aborted`, `rate_limit`, `overloaded`, …). */
  error?: string;
  durationMs: number;
}

/** The permission check decided a tool call, before any confirmation request. */
export interface PermissionDecidedEvent extends LifecycleEventBase {
  event: "permission.decided";
  toolName: string;
  toolUseId: string;
  input: Readonly<Record<string, unknown>>;
  behavior: "allow" | "ask" | "deny";
  reason: string;
  /** The deciding step, the steps consulted, and the matched rule. */
  resolution?: PermissionResolution;
}

// One trigger type for compaction strategies and hooks.
export type { CompactionTrigger };

/** A full compaction starts. */
export interface CompactionBeforeEvent extends LifecycleEventBase {
  event: "compaction.before";
  trigger: CompactionTrigger;
  messageCount: number;
  /** The conversation about to be compacted. */
  messages: readonly unknown[];
}

/** A full compaction finished. */
export interface CompactionAfterEvent extends LifecycleEventBase {
  event: "compaction.after";
  trigger: CompactionTrigger;
  /** `failed`: the conversation is unchanged. */
  outcome: "compacted" | "failed";
  messageCountBefore: number;
  messageCountAfter: number;
  summary?: string;
  error?: string;
  durationMs: number;
}

/** A session closed (also when its runtime is disposed). */
export interface SessionEndEvent extends LifecycleEventBase {
  event: "session.end";
}

export interface LifecycleEvents {
  "request.before": RequestBeforeEvent;
  "request.after": RequestAfterEvent;
  "permission.decided": PermissionDecidedEvent;
  "compaction.before": CompactionBeforeEvent;
  "compaction.after": CompactionAfterEvent;
  "session.end": SessionEndEvent;
}

/** A hook as the runtime runs it. `run` gets the frozen event and a signal. */
export interface RuntimeLifecycleHook {
  readonly id: string;
  readonly event: LifecycleEventName;
  readonly timeoutMs: number;
  readonly run: (event: LifecycleEventBase, signal: AbortSignal) => unknown;
}

interface HookLogger {
  warn(message: string): void;
}

interface HookState {
  hooks: RuntimeLifecycleHook[];
  /** Hooks from plugin extensions, replaced as a whole when plugins reload. */
  pluginHooks: (RuntimeLifecycleHook & { pluginId: string })[];
  logger: HookLogger | null;
  signal: AbortSignal | null;
  /** The delivery chain of each session (key `""` for events outside a session). */
  queues: Map<string, Promise<void>>;
}

const state = defineRuntimeState<HookState>(
  "lifecycleHooks",
  () => ({ hooks: [], pluginHooks: [], logger: null, signal: null, queues: new Map() }),
  // Disposal waits for the events emitted before it; each hook is bounded by its timeout.
  async (value) => {
    while (value.queues.size > 0) await Promise.allSettled([...value.queues.values()]);
  },
);

/** The SDK session id of the session scope, bound when the session opens. */
const sessionBinding = defineSessionState<{ sessionId: (() => string) | null }>("lifecycleHookSession", () => ({
  sessionId: null,
}));

/** Install the runtime's hooks once, before the workspace loads. */
export function installLifecycleHooks(hooks: readonly RuntimeLifecycleHook[], logger: HookLogger): void {
  const current = state();
  if (current.hooks.length > 0) throw new Error("Lifecycle hooks are already installed.");
  current.hooks = [...hooks];
  current.logger = logger;
  current.signal = currentRuntimeScope().signal;
}

/** Replace the hooks of plugin extensions; they run after the SDK caller's hooks. */
export function setPluginLifecycleHooks(
  hooks: readonly (RuntimeLifecycleHook & { pluginId: string })[],
  logger: HookLogger,
): void {
  const current = state();
  current.pluginHooks = [...hooks];
  current.logger ??= logger;
  current.signal ??= currentRuntimeScope().signal;
}

/** The hooks the SDK caller installed. */
export function sdkLifecycleHooks(): readonly RuntimeLifecycleHook[] {
  return state().hooks;
}

/** The hooks of plugin extensions, whether or not the active Agent keeps their plugin. */
export function pluginLifecycleHooks(): readonly (RuntimeLifecycleHook & { pluginId: string })[] {
  return state().pluginHooks;
}

/** The SDK caller's hooks, then those of plugin extensions the active Agent keeps. */
function runtimeHooks(current: HookState): readonly RuntimeLifecycleHook[] {
  if (current.pluginHooks.length === 0) return current.hooks;
  return [...current.hooks, ...current.pluginHooks.filter((hook) => !pluginOffByAgent(hook.pluginId))];
}

/** Bind the active session scope's events to a session. */
export function bindLifecycleSession(sessionId: () => string): void {
  sessionBinding().sessionId = sessionId;
}

/** Whether a hook listens for `event` in the runtime in scope (and requests are not being rendered). */
export function hasLifecycleHooks(event: LifecycleEventName): boolean {
  return runtimeHooks(state()).some((hook) => hook.event === event) && !renderingRequests();
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function boundSessionId(): string | null {
  try {
    return sessionBinding().sessionId?.() ?? null;
  } catch {
    return null;
  }
}

type EventFields<E extends LifecycleEventName> = Omit<LifecycleEvents[E], keyof LifecycleEventBase>;

/**
 * Emit an event to the runtime's hooks. `fields` builds the payload and runs
 * only when a hook listens; it is copied right away, so later changes to the
 * objects it returns do not reach the hooks. Never throws, never waits.
 */
export function emitLifecycleEvent<E extends LifecycleEventName>(
  event: E,
  fields: () => EventFields<E>,
  source: { agent?: LifecycleAgent; sessionId?: string } = {},
): void {
  try {
    if (!hasLifecycleHooks(event)) return;
    const current = state();
    const payload = deepFreeze(
      structuredClone({
        event,
        time: new Date().toISOString(),
        sessionId: source.sessionId ?? boundSessionId(),
        ...(source.agent ? { agent: { id: source.agent.id, type: source.agent.type } } : {}),
        ...fields(),
      }),
    ) as LifecycleEventBase;
    const key = payload.sessionId ?? "";
    const previous = current.queues.get(key) ?? Promise.resolve();
    const next = previous.then(() => deliver(current, payload));
    current.queues.set(key, next);
    void next.then(() => {
      if (current.queues.get(key) === next) current.queues.delete(key);
    });
  } catch (error) {
    state().logger?.warn(`[hooks] could not emit ${event}: ${message(error)}`);
  }
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

async function deliver(current: HookState, payload: LifecycleEventBase): Promise<void> {
  for (const hook of runtimeHooks(current)) {
    if (hook.event !== payload.event) continue;
    const timeout = new AbortController();
    const signal = current.signal ? AbortSignal.any([timeout.signal, current.signal]) : timeout.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => {
        timeout.abort(new Error(`timed out after ${hook.timeoutMs} ms`));
        resolve("timeout");
      }, hook.timeoutMs);
    });
    const started = performance.now();
    let outcome: "success" | "timeout" | "failed" = "success";
    let failure: string | undefined;
    try {
      const running = Promise.resolve().then(() => hook.run(payload, signal));
      running.catch(() => {});
      const settled = await Promise.race([running.then(() => "done" as const), timedOut]);
      if (settled === "timeout") {
        outcome = "timeout";
        current.logger?.warn(`[hooks] hook "${hook.id}" (${payload.event}) timed out after ${hook.timeoutMs} ms.`);
      }
    } catch (error) {
      outcome = "failed";
      failure = message(error);
      current.logger?.warn(`[hooks] hook "${hook.id}" (${payload.event}) failed: ${failure}`);
    } finally {
      clearTimeout(timer);
    }
    recordSdkHookRun(hook, payload, outcome, failure, Math.round(performance.now() - started));
  }
}

/** A run of an SDK hook as a decision record: the hook, its event, and how it ended. */
function recordSdkHookRun(
  hook: RuntimeLifecycleHook,
  payload: LifecycleEventBase,
  outcome: "success" | "timeout" | "failed",
  failure: string | undefined,
  durationMs: number,
): void {
  const fields = payload as LifecycleEventBase & { requestId?: string; toolUseId?: string };
  recordDecision("hook", () => ({
    source: "hooks",
    outcome,
    durationMs,
    ...(failure ? { error: failure.slice(0, 500) } : {}),
    ...(fields.toolUseId ? { toolUseId: fields.toolUseId } : {}),
    ...(fields.requestId ? { parentRequestId: fields.requestId } : {}),
    ...(payload.agent ? { agent: payload.agent } : {}),
    detail: { hookType: "sdk" as const, event: payload.event, hook: hook.id },
  }));
}

/**
 * Mark the start of a full compaction: emits `compaction.before` and returns
 * the calls that emit `compaction.after`. `failed` rethrows its error, so it
 * can sit in a `.catch()` without changing what the caller sees.
 */
export function beginCompaction(
  trigger: CompactionTrigger,
  messages: readonly MessageParam[],
): { done(compacted: readonly MessageParam[], summary?: string): void; failed(error: unknown): never } {
  // A sub-agent's compaction runs in its request frame, which names the sub-agent.
  const agent = currentRequestFrame()?.agent;
  const source = agent ? { agent } : {};
  emitLifecycleEvent("compaction.before", () => ({ trigger, messageCount: messages.length, messages }), source);
  const started = performance.now();
  const durationMs = () => Math.round(performance.now() - started);
  return {
    done(compacted, summary) {
      emitLifecycleEvent(
        "compaction.after",
        () => ({
          trigger,
          outcome: "compacted" as const,
          messageCountBefore: messages.length,
          messageCountAfter: compacted.length,
          ...(summary !== undefined ? { summary } : {}),
          durationMs: durationMs(),
        }),
        source,
      );
    },
    failed(error) {
      emitLifecycleEvent(
        "compaction.after",
        () => ({
          trigger,
          outcome: "failed" as const,
          messageCountBefore: messages.length,
          messageCountAfter: messages.length,
          error: message(error),
          durationMs: durationMs(),
        }),
        source,
      );
      throw error;
    },
  };
}

/** `request.before` for one attempt of a traced request. */
export function emitRequestBefore(
  requestId: string,
  attempt: number,
  context: { purpose: string; agent?: LifecycleAgent },
  request: {
    protocol: string;
    model: string;
    system?: unknown;
    tools?: readonly object[];
    messages: readonly unknown[];
    params: object;
    body?: object;
  },
): void {
  emitLifecycleEvent(
    "request.before",
    () => ({
      requestId,
      attempt,
      purpose: context.purpose,
      protocol: request.protocol,
      model: request.model,
      request: {
        ...(request.system !== undefined ? { system: request.system } : {}),
        ...(request.tools !== undefined ? { tools: request.tools } : {}),
        messages: request.messages,
        params: request.params as Record<string, unknown>,
        ...(request.body !== undefined ? { body: request.body } : {}),
      },
    }),
    context.agent ? { agent: context.agent } : {},
  );
}

/** `request.after` once a traced request finished; nothing for a request that never went out. */
export function emitRequestAfter(
  requestId: string,
  context: { purpose: string; agent?: LifecycleAgent },
  model: string,
  attempts: number,
  outcome: { stopReason: string; usage: object; error?: string },
  durationMs: number,
): void {
  if (attempts === 0) return;
  emitLifecycleEvent(
    "request.after",
    () => ({
      requestId,
      purpose: context.purpose,
      model,
      outcome: outcome.error ? ("failed" as const) : ("completed" as const),
      attempts,
      stopReason: outcome.stopReason,
      usage: outcome.usage as Record<string, unknown>,
      ...(outcome.error ? { error: outcome.error } : {}),
      durationMs,
    }),
    context.agent ? { agent: context.agent } : {},
  );
}

/** `permission.decided` for a tool call the permission check decided. */
export function emitPermissionDecided(
  call: { id: string; name: string },
  input: Record<string, unknown>,
  decision: { behavior: "allow" | "ask" | "deny"; reason: string; resolution?: PermissionResolution },
  agent?: LifecycleAgent,
): void {
  emitLifecycleEvent(
    "permission.decided",
    () => ({
      toolName: call.name,
      toolUseId: call.id,
      input,
      behavior: decision.behavior,
      reason: decision.reason,
      ...(decision.resolution ? { resolution: decision.resolution } : {}),
    }),
    agent ? { agent } : {},
  );
}

/** Wait for every event emitted so far to reach the runtime's hooks. */
export async function drainLifecycleEvents(): Promise<void> {
  const current = state();
  while (current.queues.size > 0) await Promise.allSettled([...current.queues.values()]);
}
