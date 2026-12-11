/**
 * Compaction strategies an SDK caller gives a runtime (`eagent/sdk/experimental`).
 *
 * `defineCompactionStrategy()` validates a definition and returns a handle;
 * the runtime created with `compaction: handle` uses it for every full
 * compaction in place of the built-in summary request: automatic compaction,
 * `/compact`, and compaction after a prompt-too-long error. The Agent's
 * `compaction.*` settings still decide whether and when compaction runs, and
 * old tool results are cleared before the strategy is called. The function
 * runs in this Node process as trusted code. Its output is checked before the
 * conversation changes; an invalid output, a thrown error, or a cancellation
 * leaves the conversation as it was.
 */

import type { MessageParam } from "@anthropic-ai/sdk/resources/messages.js";
import {
  type CompactionStrategy,
  type CompactionStrategyInput,
  installCompactionStrategy,
} from "../context/compactionStrategy.js";
import { AgentSdkError } from "./errors.js";

export type { MessageParam };

/** What started a compaction: the threshold, `/compact`, or a prompt-too-long error. */
export type CompactionTrigger = "auto" | "manual" | "reactive";

export interface CompactionBudget {
  /** Estimated tokens of the conversation given to the strategy, with the system prompt. */
  readonly tokens: number;
  /** Estimated tokens of the system prompt, which compaction does not change. */
  readonly systemPromptTokens: number;
  /**
   * The compacted conversation, estimated with `estimateTokens()` and with
   * the system prompt added, must stay at or below this: the auto-compaction
   * threshold, so the next turn does not compact again.
   */
  readonly maxTokens: number;
  /** Context window of the model the conversation runs on. */
  readonly contextWindow: number;
  /** Recent messages the Agent keeps as they are (`compaction.keepRecentMessages`). */
  readonly keepRecentMessages: number;
}

/** What a strategy's `compact` receives. The messages are its own copy. */
export interface CompactionContext {
  /** The conversation, after old tool results were cleared. */
  readonly messages: MessageParam[];
  readonly trigger: CompactionTrigger;
  /** The text after `/compact`, if any. */
  readonly instructions?: string;
  readonly budget: CompactionBudget;
  /** Aborted when the turn is interrupted or the runtime is disposed; compaction then ends without a change. */
  readonly signal: AbortSignal;
  /** Workspace directory of the session. */
  readonly cwd: string;
  /** The token estimate the budget uses. */
  estimateTokens(messages: readonly MessageParam[]): number;
}

/**
 * What a strategy returns. The runtime puts `summary` in a message at the
 * start of the conversation, then a boundary marker, then `messages`.
 */
export interface CompactionResultInput {
  /** Text that stands for the messages left out; must not be empty. */
  summary: string;
  /**
   * The messages that follow the summary: usually the recent ones, kept
   * as they are. Each tool call needs its result in the next message, and
   * each result its call in the message before. When the conversation ends
   * with a user message, it must be the last message here, unchanged. Block
   * types must be ones the conversation already contains, or text.
   */
  messages: MessageParam[];
  /** Model usage of requests the strategy made itself, for events and logs. */
  usage?: { inputTokens: number; outputTokens: number };
}

export interface CompactionStrategyDefinition {
  /** Starts with a letter; letters, digits, `_`, `-`; at most 64 characters. `summary` names the built-in one. */
  id: string;
  description?: string;
  compact(context: CompactionContext): CompactionResultInput | Promise<CompactionResultInput>;
}

/** A validated strategy, to pass in `createAgentRuntime({ compaction })`. */
export interface DefinedCompactionStrategy {
  readonly id: string;
  readonly description: string;
}

/** What the `compacted` event reports about a compaction a strategy made. */
export interface CompactionReport {
  id: string;
  trigger: CompactionTrigger;
  /** Estimated tokens before and after, with the system prompt. */
  tokensBefore: number;
  tokensAfter: number;
  durationMs: number;
  usage?: { inputTokens: number; outputTokens: number };
}

interface Definition {
  id: string;
  description: string;
  compact: CompactionStrategyDefinition["compact"];
}

const definitions = new WeakMap<DefinedCompactionStrategy, Definition>();

const ID = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const DEFINITION_KEYS = new Set(["id", "description", "compact"]);
/** The id of the built-in summary. */
export const BUILT_IN_COMPACTION = "summary";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Validate a compaction strategy and return its handle. Throws an
 * `AgentSdkError` with code `compaction` that lists every problem.
 */
export function defineCompactionStrategy(definition: CompactionStrategyDefinition): DefinedCompactionStrategy {
  // Read every field once: a getter cannot answer differently after validation.
  const raw: Record<string, unknown> = isPlainObject(definition) ? { ...definition } : {};
  const label = typeof raw.id === "string" && raw.id ? `compaction strategy "${raw.id}"` : "compaction strategy";
  const problems: string[] = [];
  if (!isPlainObject(definition)) problems.push("the definition must be an object");
  for (const key of Object.keys(raw)) {
    if (!DEFINITION_KEYS.has(key)) problems.push(`unknown field "${key}"`);
  }
  if (typeof raw.id !== "string" || !ID.test(raw.id)) {
    problems.push("id must start with a letter and use at most 64 letters, digits, underscores, or hyphens");
  } else if (raw.id === BUILT_IN_COMPACTION) {
    problems.push(`"${BUILT_IN_COMPACTION}" is the id of the built-in strategy`);
  }
  if (raw.description !== undefined && typeof raw.description !== "string") problems.push("description must be text");
  if (typeof raw.compact !== "function") problems.push("compact must be a function");
  if (problems.length > 0) throw new AgentSdkError("compaction", `Invalid ${label}: ${problems.join("; ")}.`);

  const stored: Definition = {
    id: raw.id as string,
    description: ((raw.description as string | undefined) ?? "").trim(),
    compact: raw.compact as Definition["compact"],
  };
  const handle: DefinedCompactionStrategy = Object.freeze({ id: stored.id, description: stored.description });
  definitions.set(handle, stored);
  return handle;
}

/** The runtime's strategy for a definition. The caller's function sees only copies and the public context. */
function runtimeStrategy(definition: Definition, id: string = definition.id): CompactionStrategy {
  return {
    id,
    run(input: CompactionStrategyInput): Promise<unknown> {
      const context: CompactionContext = Object.freeze({
        messages: input.messages,
        trigger: input.trigger,
        ...(input.instructions !== undefined ? { instructions: input.instructions } : {}),
        budget: Object.freeze({ ...input.budget }),
        signal: input.signal,
        cwd: input.cwd,
        estimateTokens: (messages: readonly MessageParam[]) => input.estimateTokens(messages),
      });
      return Promise.resolve(definition.compact(context));
    },
  };
}

/**
 * @internal Install the strategy of `createAgentRuntime({ compaction })` in
 * the runtime being created. Fails with code `compaction` for a value
 * `defineCompactionStrategy()` did not return.
 */
export function registerCompactionStrategy(handle: DefinedCompactionStrategy): void {
  const definition = definitions.get(handle);
  if (!definition) {
    throw new AgentSdkError(
      "compaction",
      "AgentRuntimeOptions.compaction was not created by defineCompactionStrategy().",
    );
  }
  installCompactionStrategy(runtimeStrategy(definition));
}

/** @internal The id of a strategy handle, or undefined for a value `defineCompactionStrategy()` did not return. */
export function definedCompactionStrategyId(handle: unknown): string | undefined {
  return handle !== null && typeof handle === "object"
    ? definitions.get(handle as DefinedCompactionStrategy)?.id
    : undefined;
}

/** @internal The runtime strategy of a handle under another id (a plugin's strategy is namespaced). */
export function buildDefinedCompactionStrategy(handle: unknown, id: string): CompactionStrategy | undefined {
  const definition =
    handle !== null && typeof handle === "object" ? definitions.get(handle as DefinedCompactionStrategy) : undefined;
  return definition ? runtimeStrategy(definition, id) : undefined;
}
