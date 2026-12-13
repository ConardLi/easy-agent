/**
 * The compaction strategy a runtime uses in place of the built-in summary.
 *
 * A runtime owns at most one strategy (`createAgentRuntime({ compaction })`).
 * `compactMessages()` calls it for every full compaction: automatic, `/compact`,
 * and the one after a prompt-too-long error. The strategy gets a copy of the
 * conversation, the budget, and a cancellation signal, and returns a summary
 * and the messages to keep after it. Its output is checked before anything
 * changes: the message shapes, tool calls paired with their results, the
 * latest prompt kept, and the size against the budget. An invalid output, a
 * thrown error, or a cancellation leaves the conversation as it was and
 * raises a `CompactionStrategyError` naming the strategy.
 */

import type { ContentBlockParam, MessageParam } from "@anthropic-ai/sdk/resources/messages.js";
import { pluginOffByAgent } from "../harness/resources.js";
import { currentRuntimeScope, defineRuntimeState } from "../state/runtimeScope.js";
import { debugLog } from "../utils/log.js";
import { roughTokenCountEstimationForMessages } from "../utils/tokens.js";

export type CompactionTrigger = "auto" | "manual" | "reactive";

export interface CompactionBudget {
  /** Estimated tokens of the conversation given to the strategy, with the system prompt. */
  tokens: number;
  /** Estimated tokens of the system prompt, which compaction does not change. */
  systemPromptTokens: number;
  /** The compacted conversation, with the system prompt, must stay at or below this estimate. */
  maxTokens: number;
  /** Context window of the model the conversation runs on. */
  contextWindow: number;
  /** Recent messages the Agent keeps as they are (`compaction.keepRecentMessages`). */
  keepRecentMessages: number;
}

/** What a strategy is called with. Every field is the strategy's own copy. */
export interface CompactionStrategyInput {
  messages: MessageParam[];
  trigger: CompactionTrigger;
  /** Text after `/compact`, if any. */
  instructions?: string;
  budget: CompactionBudget;
  /** Aborted when the turn is interrupted or the runtime is disposed. */
  signal: AbortSignal;
  cwd: string;
  /** The estimate the budget uses. */
  estimateTokens(messages: readonly MessageParam[]): number;
}

/** A strategy as the runtime holds it; `run` returns the strategy's unchecked output. */
export interface CompactionStrategy {
  readonly id: string;
  run(input: CompactionStrategyInput): Promise<unknown>;
}

export interface CompactionStrategyUsage {
  inputTokens: number;
  outputTokens: number;
}

/** What a compaction by a strategy reports, for events and logs. */
export interface CompactionStrategyReport {
  id: string;
  trigger: CompactionTrigger;
  /** Estimated tokens before and after, with the system prompt. */
  tokensBefore: number;
  tokensAfter: number;
  durationMs: number;
  /** Model usage the strategy reported, if it made requests of its own. */
  usage?: CompactionStrategyUsage;
}

export type CompactionStrategyFailure = "invalid" | "failed" | "cancelled";

export class CompactionStrategyError extends Error {
  constructor(
    readonly strategy: string,
    readonly reason: CompactionStrategyFailure,
    detail: string,
    options?: { cause?: unknown },
  ) {
    super(
      reason === "cancelled"
        ? `Compaction strategy "${strategy}" was cancelled; the conversation is unchanged.`
        : reason === "invalid"
          ? `Compaction strategy "${strategy}" returned an invalid result: ${detail}. The conversation is unchanged.`
          : `Compaction strategy "${strategy}" failed: ${detail}. The conversation is unchanged.`,
      options,
    );
    this.name = "CompactionStrategyError";
  }
}

const state = defineRuntimeState("compactionStrategy", () => ({
  strategy: null as CompactionStrategy | null,
  /** The strategy of a plugin extension; the SDK caller's strategy takes precedence over it. */
  plugin: null as (CompactionStrategy & { pluginId: string }) | null,
}));

/** Install the runtime's strategy; null goes back to the built-in summary. */
export function installCompactionStrategy(strategy: CompactionStrategy | null): void {
  state().strategy = strategy;
}

/** Replace the strategy plugin extensions provide (at most one); null removes it. */
export function setPluginCompactionStrategy(strategy: (CompactionStrategy & { pluginId: string }) | null): void {
  state().plugin = strategy;
}

/** The strategy the SDK caller installed, if any. */
export function sdkCompactionStrategy(): CompactionStrategy | null {
  return state().strategy;
}

/** The plugin extension's strategy, whether or not it is the active one. */
export function pluginCompactionStrategy(): (CompactionStrategy & { pluginId: string }) | null {
  return state().plugin;
}

/**
 * The runtime's strategy, or null for the built-in summary: the SDK caller's,
 * else a plugin extension's when the active Agent keeps that plugin.
 */
export function activeCompactionStrategy(): CompactionStrategy | null {
  const current = state();
  if (current.strategy) return current.strategy;
  return current.plugin && !pluginOffByAgent(current.plugin.pluginId) ? current.plugin : null;
}

// ─── Output checks ─────────────────────────────────────────────────────

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function blocksOf(message: MessageParam): ContentBlockParam[] {
  return Array.isArray(message.content) ? message.content : [];
}

function blockTypes(messages: readonly MessageParam[]): Set<string> {
  return new Set(messages.flatMap((message) => blocksOf(message).map((block) => block.type)));
}

const toolUseIds = (message: MessageParam | undefined): string[] =>
  message?.role === "assistant"
    ? blocksOf(message).flatMap((block) => (block.type === "tool_use" ? [block.id] : []))
    : [];
const toolResultIds = (message: MessageParam | undefined): string[] =>
  message?.role === "user"
    ? blocksOf(message).flatMap((block) => (block.type === "tool_result" ? [block.tool_use_id] : []))
    : [];

/** Tool calls of `messages` whose results are not in the next message. */
function unansweredToolUses(messages: readonly MessageParam[]): Set<string> {
  const open = new Set<string>();
  messages.forEach((message, index) => {
    const answered = new Set(toolResultIds(messages[index + 1]));
    for (const id of toolUseIds(message)) if (!answered.has(id)) open.add(id);
  });
  return open;
}

/** Problems of one message's shape, or none. */
function messageProblems(value: unknown, index: number, allowedTypes: ReadonlySet<string>): string[] {
  const where = `messages[${index}]`;
  if (!isPlainObject(value)) return [`${where} must be an object`];
  if (value.role !== "user" && value.role !== "assistant") return [`${where}.role must be "user" or "assistant"`];
  if (typeof value.content === "string") return value.content ? [] : [`${where}.content must not be empty`];
  if (!Array.isArray(value.content) || value.content.length === 0) {
    return [`${where}.content must be text or a non-empty array of blocks`];
  }
  const problems: string[] = [];
  value.content.forEach((block: unknown, blockIndex: number) => {
    const at = `${where}.content[${blockIndex}]`;
    if (!isPlainObject(block) || typeof block.type !== "string") {
      problems.push(`${at} must be a block with a type`);
      return;
    }
    if (!allowedTypes.has(block.type)) {
      problems.push(`${at} has type "${block.type}", which the conversation did not contain`);
      return;
    }
    if (block.type === "text" && typeof block.text !== "string") problems.push(`${at}.text must be text`);
    if (block.type === "tool_use") {
      if (value.role !== "assistant") problems.push(`${at}: tool_use blocks belong to assistant messages`);
      if (typeof block.id !== "string" || typeof block.name !== "string" || !isPlainObject(block.input)) {
        problems.push(`${at}: tool_use needs id, name, and an input object`);
      }
    }
    if (block.type === "tool_result") {
      if (value.role !== "user") problems.push(`${at}: tool_result blocks belong to user messages`);
      if (typeof block.tool_use_id !== "string") problems.push(`${at}: tool_result needs tool_use_id`);
    }
  });
  return problems;
}

function pairingProblems(messages: readonly MessageParam[], input: readonly MessageParam[]): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  messages.forEach((message, index) => {
    for (const id of toolUseIds(message)) {
      if (seen.has(id)) problems.push(`tool_use id "${id}" appears more than once`);
      seen.add(id);
    }
    const called = new Set(toolUseIds(messages[index - 1]));
    for (const id of toolResultIds(message)) {
      if (!called.has(id)) {
        problems.push(`messages[${index}] has a tool_result for "${id}" without its tool_use in the message before`);
      }
    }
  });
  // A call may stay unanswered only where the conversation itself left it so.
  const alreadyOpen = unansweredToolUses(input);
  for (const id of unansweredToolUses(messages)) {
    if (!alreadyOpen.has(id)) problems.push(`tool_use "${id}" has no tool_result in the next message`);
  }
  return problems;
}

function usageOf(value: unknown): CompactionStrategyUsage | string | undefined {
  if (value === undefined) return undefined;
  const count = (field: unknown) => typeof field === "number" && Number.isSafeInteger(field) && field >= 0;
  if (!isPlainObject(value) || !count(value.inputTokens) || !count(value.outputTokens)) {
    return "usage must be { inputTokens, outputTokens } with non-negative integers";
  }
  return { inputTokens: value.inputTokens as number, outputTokens: value.outputTokens as number };
}

export interface CheckedOutput {
  summary: string;
  messages: MessageParam[];
  usage?: CompactionStrategyUsage;
}

/**
 * Check a strategy's output against the conversation it was given. Returns
 * the problems found, or a copy of the output to use.
 */
export function checkStrategyOutput(
  output: unknown,
  input: readonly MessageParam[],
): { ok: true; value: CheckedOutput } | { ok: false; problems: string[] } {
  if (!isPlainObject(output)) return { ok: false, problems: ["expected { summary, messages }"] };
  const problems: string[] = [];
  for (const key of Object.keys(output)) {
    if (!["summary", "messages", "usage"].includes(key)) problems.push(`unknown field "${key}"`);
  }
  if (typeof output.summary !== "string" || !output.summary.trim()) problems.push("summary must be non-empty text");
  const usage = usageOf(output.usage);
  if (typeof usage === "string") problems.push(usage);
  if (!Array.isArray(output.messages)) {
    problems.push("messages must be an array");
    return { ok: false, problems };
  }
  let messages: MessageParam[];
  try {
    messages = structuredClone(output.messages) as MessageParam[];
  } catch {
    return { ok: false, problems: [...problems, "messages must be plain data"] };
  }
  const allowedTypes = blockTypes(input);
  allowedTypes.add("text");
  messages.forEach((message, index) => {
    problems.push(...messageProblems(message, index, allowedTypes));
  });
  if (problems.length === 0) problems.push(...pairingProblems(messages, input));
  // The prompt the model has not answered yet must still be there to answer.
  const last = input.at(-1);
  if (problems.length === 0 && last?.role === "user" && !isDeepStrictEqual(messages.at(-1), last)) {
    problems.push("the conversation ends with a user message, which must stay the last message unchanged");
  }
  if (problems.length > 0) return { ok: false, problems };
  return {
    ok: true,
    value: { summary: output.summary as string, messages, ...(usage && typeof usage !== "string" ? { usage } : {}) },
  };
}

function isDeepStrictEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

// ─── Running a strategy ────────────────────────────────────────────────

export interface StrategyRun {
  messages: MessageParam[];
  trigger: CompactionTrigger;
  instructions?: string;
  budget: CompactionBudget;
  signal?: AbortSignal;
  cwd: string;
  /** The compacted conversation the runtime would keep for a checked output. */
  assemble(output: CheckedOutput): MessageParam[];
}

export interface StrategyOutcome {
  output: CheckedOutput;
  compacted: MessageParam[];
  report: CompactionStrategyReport;
}

const estimateTokens = (messages: readonly MessageParam[]): number => roughTokenCountEstimationForMessages(messages);

/**
 * Run `strategy` once and check what it returns. Throws a
 * `CompactionStrategyError` for an invalid output, a thrown error, or a
 * cancellation; the caller keeps the conversation it had.
 */
export async function runCompactionStrategy(strategy: CompactionStrategy, run: StrategyRun): Promise<StrategyOutcome> {
  const started = performance.now();
  // The turn's interrupt, and the runtime's disposal.
  const runtimeSignal = currentRuntimeScope().signal;
  const signal = run.signal ? AbortSignal.any([run.signal, runtimeSignal]) : runtimeSignal;
  const log = (outcome: string, extra: Record<string, unknown> = {}) =>
    debugLog("compact", "strategy", {
      id: strategy.id,
      trigger: run.trigger,
      outcome,
      tokensBefore: run.budget.tokens,
      durationMs: Math.round(performance.now() - started),
      ...extra,
    });
  if (signal.aborted) {
    log("cancelled");
    throw new CompactionStrategyError(strategy.id, "cancelled", "");
  }

  let stopWaiting = () => {};
  const cancelled = new Promise<never>((_resolve, reject) => {
    const onAbort = () => reject(new CompactionStrategyError(strategy.id, "cancelled", ""));
    signal.addEventListener("abort", onAbort, { once: true });
    stopWaiting = () => signal.removeEventListener("abort", onAbort);
  });
  let output: unknown;
  try {
    // The strategy gets copies: nothing it changes reaches the conversation.
    const returned = Promise.resolve().then(() =>
      strategy.run({
        messages: structuredClone(run.messages),
        trigger: run.trigger,
        ...(run.instructions !== undefined ? { instructions: run.instructions } : {}),
        budget: { ...run.budget },
        signal,
        cwd: run.cwd,
        estimateTokens,
      }),
    );
    returned.catch(() => {});
    output = await Promise.race([returned, cancelled]);
  } catch (error) {
    if (error instanceof CompactionStrategyError || signal.aborted) {
      log("cancelled");
      throw error instanceof CompactionStrategyError
        ? error
        : new CompactionStrategyError(strategy.id, "cancelled", "", { cause: error });
    }
    const detail = error instanceof Error ? error.message : String(error);
    log("failed", { error: detail });
    throw new CompactionStrategyError(strategy.id, "failed", detail, { cause: error });
  } finally {
    stopWaiting();
  }
  if (signal.aborted) {
    log("cancelled");
    throw new CompactionStrategyError(strategy.id, "cancelled", "");
  }

  const checked = checkStrategyOutput(output, run.messages);
  if (!checked.ok) {
    log("invalid", { problems: checked.problems });
    throw new CompactionStrategyError(strategy.id, "invalid", checked.problems.join("; "));
  }
  const compacted = run.assemble(checked.value);
  const tokensAfter = estimateTokens(compacted) + run.budget.systemPromptTokens;
  if (tokensAfter > run.budget.maxTokens) {
    const detail = `the compacted conversation is about ${tokensAfter} tokens, over the budget of ${run.budget.maxTokens}`;
    log("invalid", { problems: [detail] });
    throw new CompactionStrategyError(strategy.id, "invalid", detail);
  }
  const report: CompactionStrategyReport = {
    id: strategy.id,
    trigger: run.trigger,
    tokensBefore: run.budget.tokens,
    tokensAfter,
    durationMs: Math.round(performance.now() - started),
    ...(checked.value.usage ? { usage: checked.value.usage } : {}),
  };
  log("applied", { tokensAfter, ...(report.usage ? { usage: report.usage } : {}) });
  return { output: checked.value, compacted, report };
}
