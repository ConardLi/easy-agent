import { createMessage } from "../services/api/streaming.js";
import { isPromptTooLongError } from "../services/api/errors.js";
import { resolveSideRequestModel } from "../services/api/roleModel.js";
import { randomUUID } from "node:crypto";
import { beginCompaction } from "../hooks/lifecycle.js";
import { recordDecision } from "../trace/decisions.js";
import { harnessSetting } from "../harness/active.js";
import { runtimeWorkspace } from "../state/workspace.js";
import { debugLog } from "../utils/log.js";
import { markMessageSource } from "../core/messageSources.js";
import {
  buildTokenBudgetSnapshot,
  estimateSystemPromptTokens,
  getAutoCompactThreshold,
  getContextWindowForModel,
  getEffectiveContextWindowSize,
  roughTokenCountEstimationForMessages,
  tokenCountWithEstimation,
} from "../utils/tokens.js";
import {
  activeCompactionStrategy,
  type CompactionStrategyReport,
  type CompactionTrigger,
  runCompactionStrategy,
} from "./compactionStrategy.js";
import type { MessageParam, ContentBlockParam } from "@anthropic-ai/sdk/resources/messages.js";
import type { Usage } from "../types/message.js";
import { COMPACT_DISCOVERED_TOOLS_KEY, extractDiscoveredToolNames } from "../utils/toolSearch.js";
import { restoreWorkingState } from "./compactionRestore.js";
import { existingPlan } from "./plans.js";

/** A cleared tool result starts with this. */
export const OLD_TOOL_RESULT_PLACEHOLDER = "[Old tool result cleared";
const MICROCOMPACT_MIN_MESSAGES = 10;
/** Tools whose results the model can get again by calling them again. */
const CLEARABLE_TOOLS = new Set([
  "Read",
  "Grep",
  "Glob",
  "Bash",
  "PowerShell",
  "BashOutput",
  "WebFetch",
  "WebSearch",
  "LSP",
]);
/** Results shorter than this stay: clearing them saves little and loses the detail. */
const MIN_CLEARED_CHARS = 1_000;

const NO_TOOLS_PREAMBLE = `CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.

- Do NOT use Read, Bash, Grep, Glob, Edit, Write, or ANY other tool.
- You already have all the context you need in the conversation above.
- Tool calls will be REJECTED and will waste your only turn — you will fail the task.
- Your entire response must be plain text: an <analysis> block followed by a <summary> block.
`;

const DETAILED_ANALYSIS_INSTRUCTION_BASE = `Before providing your final summary, wrap your analysis in <analysis> tags to organize your thoughts and ensure you've covered all necessary points. In your analysis process:

1. Chronologically analyze each message and section of the conversation. For each section thoroughly identify:
   - The user's explicit requests and intents
   - Your approach to addressing the user's requests
   - Key decisions, technical concepts and code patterns
   - Specific details like:
     - file names
     - full code snippets
     - function signatures
     - file edits
   - Errors that you ran into and how you fixed them
   - Pay special attention to specific user feedback that you received, especially if the user told you to do something differently.
2. Double-check for technical accuracy and completeness, addressing each required element thoroughly.`;

const BASE_COMPACT_PROMPT = `Your task is to create a detailed summary of the conversation so far, paying close attention to the user's explicit requests and your previous actions.
This summary should be thorough in capturing technical details, code patterns, and architectural decisions that would be essential for continuing development work without losing context.

${DETAILED_ANALYSIS_INSTRUCTION_BASE}

Your summary should include the following sections:

1. Primary Request and Intent: Capture all of the user's explicit requests and intents in detail
2. Key Technical Concepts: List all important technical concepts, technologies, and frameworks discussed.
3. Files and Code Sections: Enumerate specific files and code sections examined, modified, or created. Pay special attention to the most recent messages and include full code snippets where applicable and include a summary of why this file read or edit is important.
4. Errors and fixes: List all errors that you ran into, and how you fixed them. Pay special attention to specific user feedback that you received, especially if the user told you to do something differently.
5. Problem Solving: Document problems solved and any ongoing troubleshooting efforts.
6. All user messages: List ALL user messages that are not tool results. These are critical for understanding the users' feedback and changing intent.
7. Pending Tasks: Outline any pending tasks that you have explicitly been asked to work on.
8. Current Work: Describe in detail precisely what was being worked on immediately before this summary request, paying special attention to the most recent messages from both user and assistant. Include file names and code snippets where applicable.
9. Optional Next Step: List the next step that you will take that is related to the most recent work you were doing.

Please provide your summary based on the conversation so far, following this structure and ensuring precision and thoroughness in your response.`;

export interface CompactBoundaryMetadata {
  compactType: "auto" | "manual";
  reason?: string;
  originalMessageCount: number;
  compactedToolIds?: string[];
  /**
   * Deferred tools that had been loaded via ToolSearch before compaction.
   * The summary does not preserve the tool_reference blocks, so the set is
   * snapshotted here and read back by `extractDiscoveredToolNames` so the
   * post-compact requests keep sending those schemas.
   */
  discoveredTools?: string[];
}

export interface CompactBoundaryMessage {
  role: "assistant";
  content: string;
}

export interface CompactionResult {
  messages: MessageParam[];
  summary?: string;
  didCompact: boolean;
  didMicroCompact: boolean;
  /** Set when the runtime's compaction strategy made the summary. */
  strategy?: CompactionStrategyReport;
}

export interface CompactionCheckOptions {
  usage?: Usage;
  usageAnchorIndex?: number;
  systemPrompt?: string;
  force?: boolean;
  /** The conversation's model; the Agent's compaction role wins over it, and the main model stands in without either. */
  model?: string;
  /** Workspace of the session; the compaction role's profile is resolved there. */
  cwd?: string;
  /** Aborted when the turn is interrupted; stops the summary request or the runtime's strategy. */
  signal?: AbortSignal;
  /** Why compaction runs, for the runtime's strategy and lifecycle hooks; unset is `manual` with a focus and `auto` without. */
  trigger?: CompactionTrigger;
  /** Milliseconds since the last model response, for clearing old tool results after idling. */
  idleMs?: number;
  /** The open plan items as text, for the state a summary brings back. */
  planItems?: () => Promise<string | undefined>;
  /**
   * The conversation's record of cleared content. With it, clearing adds to
   * the record and leaves the returned conversation as it was; send the
   * model `modelView(messages, cleared)`. Without it, the returned
   * conversation has the results cleared.
   */
  cleared?: ClearedContent;
}

function isContentBlocks(content: unknown): content is ContentBlockParam[] {
  return Array.isArray(content);
}

function collectToolIdsFromMessage(message: MessageParam): string[] {
  if (!isContentBlocks(message.content)) return [];
  return message.content
    .filter((block): block is Extract<ContentBlockParam, { type: "tool_use" }> => block.type === "tool_use")
    .map((block) => block.id);
}

function collectToolResultIdsFromMessage(message: MessageParam): string[] {
  if (!isContentBlocks(message.content)) return [];
  return message.content
    .filter((block): block is Extract<ContentBlockParam, { type: "tool_result" }> => block.type === "tool_result")
    .map((block) => block.tool_use_id);
}

function microCompactToolResultContent(content: unknown): string | null {
  if (Array.isArray(content)) {
    const hasOnlyBinary = content.every((b: any) => b.type === "image" || b.type === "document");
    if (hasOnlyBinary) return "[image]";
  }
  return null;
}

/** The text of a tool result, for its size. */
function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block: { type?: string; text?: string }) => (block.type === "text" ? (block.text ?? "") : ""))
    .join("");
}

/** A short description of a call, for the note that replaces its result. */
function describeCall(name: string, input: unknown): string {
  const fields = (input ?? {}) as Record<string, unknown>;
  const text = (value: unknown) => (typeof value === "string" ? value : undefined);
  const shorten = (value: string) => {
    const line = value.split("\n")[0]!;
    return line.length > 120 || value.includes("\n") ? `${line.slice(0, 120)}…` : line;
  };
  const target =
    text(fields.file_path) ??
    text(fields.command) ??
    text(fields.pattern) ??
    text(fields.url) ??
    text(fields.query) ??
    text(fields.shell_id);
  if (!target) return name;
  const where = typeof fields.offset === "number" ? ` from line ${fields.offset}` : "";
  const inPath = text(fields.path) && !text(fields.file_path) ? ` in ${text(fields.path)}` : "";
  return `${name} ${shorten(target)}${where}${inPath}`;
}

/** The note an old result is replaced by. */
function clearedNote(name: string, input: unknown): string {
  return `${OLD_TOOL_RESULT_PLACEHOLDER} to save context: ${describeCall(name, input)}. Call the tool again if you need the result.]`;
}

/** Each tool call's name and input, by id. */
function toolCallsById(messages: readonly MessageParam[]): Map<string, { name: string; input: unknown }> {
  const calls = new Map<string, { name: string; input: unknown }>();
  for (const message of messages) {
    if (!isContentBlocks(message.content)) continue;
    for (const block of message.content) {
      if (block.type === "tool_use") calls.set(block.id, { name: block.name, input: block.input });
    }
  }
  return calls;
}

/**
 * What micro-compaction has cleared in one conversation: tool results by
 * call id, and messages whose images are collapsed. The conversation itself
 * keeps everything, so the UI, the transcript, and rewind still have the
 * results; `modelView` gives what the model is sent instead.
 */
export class ClearedContent {
  readonly results = new Set<string>();
  readonly imageMessages = new WeakSet<object>();
  #imageCount = 0;
  #unsentSavings = 0;

  get size(): number {
    return this.results.size + this.#imageCount;
  }

  /**
   * Estimated tokens cleared since the model was last sent the
   * conversation. The usage of the last response still counts them, so an
   * estimate from that usage takes them off (`estimateSentTokens`).
   */
  get unsentSavings(): number {
    return this.#unsentSavings;
  }

  addUnsentSavings(tokens: number): void {
    this.#unsentSavings += Math.max(0, tokens);
  }

  /** The model was sent the conversation as it is now cleared. */
  markSent(): void {
    this.#unsentSavings = 0;
  }

  addImageMessage(message: MessageParam): void {
    if (this.imageMessages.has(message)) return;
    this.imageMessages.add(message);
    this.#imageCount++;
  }

  /** Forget everything, after a summary replaced the conversation. */
  reset(): void {
    this.results.clear();
    this.#imageCount = 0;
    this.#unsentSavings = 0;
  }
}

/**
 * The size of the conversation as the model would be sent it now: the
 * cleared view, counted from the last response's usage when there is one,
 * less what was cleared since that response.
 */
export function estimateSentTokens(
  messages: readonly MessageParam[],
  cleared: ClearedContent | undefined,
  options: { usage?: Usage; usageAnchorIndex?: number; systemPrompt?: string } = {},
): number {
  const estimate = tokenCountWithEstimation(modelView(messages as MessageParam[], cleared), options);
  const fromUsage =
    options.usage !== undefined && options.usageAnchorIndex !== undefined && options.usageAnchorIndex >= 0;
  return fromUsage && cleared ? Math.max(0, estimate - cleared.unsentSavings) : estimate;
}

function hasImage(message: MessageParam): boolean {
  return isContentBlocks(message.content) && message.content.some((block) => block.type === "image");
}

/** The results and image messages outside the recent window that are worth clearing and not cleared yet. */
function clearableContent(
  messages: readonly MessageParam[],
  cleared: ClearedContent,
): { resultIds: string[]; imageMessages: MessageParam[] } {
  const resultIds: string[] = [];
  const imageMessages: MessageParam[] = [];
  if (messages.length < MICROCOMPACT_MIN_MESSAGES) return { resultIds, imageMessages };
  const calls = toolCallsById(messages);
  const end = Math.max(0, messages.length - keepRecentMessages());
  for (const message of messages.slice(0, end)) {
    if (!isContentBlocks(message.content)) continue;
    if (hasImage(message) && !cleared.imageMessages.has(message)) imageMessages.push(message);
    for (const block of message.content) {
      if (block.type !== "tool_result" || cleared.results.has(block.tool_use_id)) continue;
      if (microCompactToolResultContent(block.content)) {
        resultIds.push(block.tool_use_id);
        continue;
      }
      // Tool results carry no tool name: the call with the same id has it.
      const call = calls.get(block.tool_use_id);
      if (!call || !CLEARABLE_TOOLS.has(call.name)) continue;
      const text = toolResultText(block.content);
      if (text.startsWith(OLD_TOOL_RESULT_PLACEHOLDER) || text.length < MIN_CLEARED_CHARS) continue;
      resultIds.push(block.tool_use_id);
    }
  }
  return { resultIds, imageMessages };
}

/** Record in `cleared` what is worth clearing now; returns the ids of the results it adds. */
function clearOldContent(messages: readonly MessageParam[], cleared: ClearedContent): string[] {
  const { resultIds, imageMessages } = clearableContent(messages, cleared);
  for (const id of resultIds) cleared.results.add(id);
  for (const message of imageMessages) cleared.addImageMessage(message);
  return resultIds;
}

/** The conversation as the model is sent it: cleared results replaced by a note, collapsed images by `[image]`. */
export function modelView(messages: MessageParam[], cleared: ClearedContent | undefined): MessageParam[] {
  if (!cleared || cleared.size === 0) return messages;
  const calls = toolCallsById(messages);
  return messages.map((message) => {
    if (!isContentBlocks(message.content)) return message;
    const collapseImages = cleared.imageMessages.has(message);
    if (
      !collapseImages &&
      !message.content.some((block) => block.type === "tool_result" && cleared.results.has(block.tool_use_id))
    ) {
      return message;
    }
    const content = message.content.map((block) => {
      if (block.type === "image" && collapseImages) return { type: "text" as const, text: "[image]" };
      if (block.type !== "tool_result" || !cleared.results.has(block.tool_use_id)) return block;
      const binary = microCompactToolResultContent(block.content);
      if (binary) return { ...block, content: binary };
      const call = calls.get(block.tool_use_id);
      return { ...block, content: clearedNote(call?.name ?? "tool", call?.input) };
    });
    return { ...message, content } as MessageParam;
  });
}

/** Recent messages compaction keeps as they are (`compaction.keepRecentMessages`). */
function keepRecentMessages(): number {
  return harnessSetting<number>("compaction.keepRecentMessages");
}

/**
 * Clear old results of tools that can be called again, and old images,
 * keeping the Agent's number of recent messages as they are. Results under
 * about a thousand characters, and results already cleared, stay. Returns
 * the conversation as the model would be sent it.
 */
export function microCompactMessages(messages: MessageParam[]): {
  messages: MessageParam[];
  compactedToolIds: string[];
} {
  const cleared = new ClearedContent();
  const compactedToolIds = clearOldContent(messages, cleared);
  return { messages: modelView(messages, cleared), compactedToolIds };
}

/**
 * Conversation size at which old tool results are cleared: the Agent's
 * `compaction.microcompactThreshold` share of the effective window, never
 * past the auto-compaction threshold.
 */
export function getMicroCompactThreshold(model: string): number {
  const fraction = harnessSetting<number>("compaction.microcompactThreshold");
  return Math.min(Math.floor(getEffectiveContextWindowSize(model) * fraction), getAutoCompactThreshold(model));
}

/**
 * Why old tool results should be cleared now: the conversation reached the
 * threshold, or the last model response is older than
 * `compaction.microcompactIdleMinutes` (its prompt cache has expired, so
 * changing old messages costs nothing). Undefined when neither holds.
 */
export function microCompactReason(
  estimatedTokens: number,
  model: string,
  idleMs?: number,
): "threshold" | "idle" | undefined {
  if (estimatedTokens >= getMicroCompactThreshold(model)) return "threshold";
  const idleMinutes = harnessSetting<number>("compaction.microcompactIdleMinutes");
  if (idleMinutes > 0 && idleMs !== undefined && idleMs >= idleMinutes * 60_000) return "idle";
  return undefined;
}

function makeCompactBoundary(metadata: CompactBoundaryMetadata): CompactBoundaryMessage {
  return {
    role: "assistant",
    content: [
      "[CompactBoundary]",
      `type=${metadata.compactType}`,
      `messages=${metadata.originalMessageCount}`,
      metadata.reason ? `reason=${metadata.reason}` : "",
      metadata.compactedToolIds?.length ? `compacted_tool_ids=${metadata.compactedToolIds.join(",")}` : "",
      metadata.discoveredTools?.length ? `${COMPACT_DISCOVERED_TOOLS_KEY}=${metadata.discoveredTools.join(",")}` : "",
    ]
      .filter(Boolean)
      .join(" "),
  };
}

export function getMessagesAfterCompactBoundary(messages: MessageParam[]): MessageParam[] {
  const boundaryIndex = [...messages]
    .reverse()
    .findIndex((message) => typeof message.content === "string" && message.content.startsWith("[CompactBoundary]"));

  if (boundaryIndex === -1) return messages;
  const absoluteIndex = messages.length - boundaryIndex - 1;
  return messages.slice(absoluteIndex + 1);
}

/**
 * The first start after `start` that drops at least one message and leaves no
 * `tool_result` without its call, or the end when every message is dropped.
 */
function nextSmallerTailStart(messages: MessageParam[], start: number): number {
  for (let next = start + 1; next < messages.length; next++) {
    const tail = messages.slice(next);
    const toolUses = new Set(tail.flatMap(collectToolIdsFromMessage));
    const dangling = tail.flatMap(collectToolResultIdsFromMessage).some((id) => !toolUses.has(id));
    if (!dangling) return next;
  }
  return messages.length;
}

function findPreservedTailStart(messages: MessageParam[], desiredCount: number): number {
  let start = Math.max(0, messages.length - desiredCount);

  while (start > 0) {
    const tail = messages.slice(start);
    const toolUses = new Set(tail.flatMap(collectToolIdsFromMessage));
    const toolResults = new Set(tail.flatMap(collectToolResultIdsFromMessage));
    const hasDanglingResult = [...toolResults].some((toolUseId) => !toolUses.has(toolUseId));
    if (!hasDanglingResult) {
      return start;
    }
    start -= 1;
  }

  return 0;
}

/** Output tokens of a summary request, at most what the window reserves for output. */
const SUMMARY_MAX_TOKENS = 8_000;
/** Times the summary request is retried with its earliest messages left out. */
const MAX_SUMMARY_TRIMS = 3;
/** Share of the request's estimated tokens each trim leaves out, at least. */
const SUMMARY_TRIM_SHARE = 0.25;

/** A tool result longer than this goes into the summary request shortened. */
const SUMMARY_RESULT_CHARS = 4_000;
const SUMMARY_RESULT_HEAD = 3_000;
const SUMMARY_RESULT_TAIL = 1_000;

/** `text` within the summary request's limit for one result: its start and end, and how much is left out. */
function shortenedForSummary(text: string): string {
  if (text.length <= SUMMARY_RESULT_CHARS) return text;
  const left = text.length - SUMMARY_RESULT_HEAD - SUMMARY_RESULT_TAIL;
  return `${text.slice(0, SUMMARY_RESULT_HEAD)}\n[… ${left} characters left out of the summary request …]\n${text.slice(-SUMMARY_RESULT_TAIL)}`;
}

/**
 * The conversation as the summary request carries it: tool results longer
 * than 4000 characters keep their start and end, images and documents are
 * placeholders, and reasoning keeps its text without signatures. Recent
 * results can be larger than the whole window; the summary needs what they
 * were, and the files come back after it as they are on disk.
 */
function summaryInput(messages: readonly MessageParam[]): MessageParam[] {
  const placeholder = (type: string) => ({ type: "text" as const, text: type === "image" ? "[image]" : `[${type}]` });
  return messages.map((message) => {
    if (!isContentBlocks(message.content)) return message;
    const content = message.content.flatMap((block): ContentBlockParam[] => {
      if (block.type === "image" || block.type === "document") return [placeholder(block.type)];
      if (block.type === "redacted_thinking") return [];
      if (block.type === "thinking") return [{ type: "text", text: `(reasoning) ${block.thinking}` }];
      if (block.type !== "tool_result") return [block];
      if (typeof block.content === "string") return [{ ...block, content: shortenedForSummary(block.content) }];
      if (!Array.isArray(block.content)) return [block];
      const binary = microCompactToolResultContent(block.content);
      return [{ ...block, content: binary ?? shortenedForSummary(toolResultText(block.content)) }];
    });
    return { ...message, content } as MessageParam;
  });
}

/** Estimated tokens of the summary request's conversation, as it is sent. */
function summaryInputTokens(input: readonly MessageParam[]): number {
  return Math.ceil(JSON.stringify(input).length / 4);
}

const SHORTER_SUMMARY_INSTRUCTION = `

## Length
Your previous summary was cut off at the output limit. Keep the analysis brief and write a shorter summary: give file paths and signatures instead of whole code, and keep only the snippets needed to continue.`;

/** Why a summary is not usable, or its text. */
export function extractSummary(
  text: string,
  stopReason: string | null | undefined,
): { summary: string } | { problem: string } {
  const opened = text.lastIndexOf("<summary>");
  const closed = text.lastIndexOf("</summary>");
  if (opened !== -1 && closed > opened) {
    const summary = text.slice(opened + "<summary>".length, closed).trim();
    return summary ? { summary } : { problem: "the summary is empty" };
  }
  if (stopReason === "max_tokens" || opened !== -1) return { problem: "the summary was cut off at the output limit" };
  // A model that does not use the tags: everything except the analysis draft.
  const summary = text.replace(/<analysis>[\s\S]*?(<\/analysis>|$)/g, "").trim();
  return summary ? { summary } : { problem: "the summary is empty" };
}

/**
 * The messages from the first start that leaves out at least a quarter of
 * the estimated tokens and no tool result without its call; empty when no
 * such start keeps a message.
 */
function withoutEarliest(messages: MessageParam[]): MessageParam[] {
  const total = roughTokenCountEstimationForMessages(messages);
  let start = 0;
  while (start < messages.length) {
    start = nextSmallerTailStart(messages, start);
    if (total - roughTokenCountEstimationForMessages(messages.slice(start)) >= total * SUMMARY_TRIM_SHARE) break;
  }
  return messages.slice(start);
}

/**
 * Ask the compaction model for a summary of `messages`. The request carries
 * them shortened (`summaryInput`), without the earliest ones when they cannot
 * fit the summary model's window. The analysis draft the prompt asks for is
 * left out. A summary cut off at the output limit is asked for once more,
 * shorter, and is an error the second time. A request the model refuses as
 * too long is sent again without its earliest messages, up to three times.
 * The summary says how many messages it does not cover.
 */
async function summarizeMessages(
  messages: MessageParam[],
  focus: string | undefined,
  options: Pick<CompactionCheckOptions, "model" | "cwd" | "signal">,
  requestId?: string,
): Promise<{ summary: string; droppedMessages: number }> {
  const extraInstruction = focus ? `\n\n## Compact Instructions\n${focus}` : "";
  const target = await resolveSideRequestModel("compaction", options.model, options.cwd, requestId);
  // The window keeps part of itself for output; the summary stays within it.
  const summaryModel = target.model ?? options.model ?? harnessSetting<string>("model.main");
  const reservedForOutput = getContextWindowForModel(summaryModel) - getEffectiveContextWindowSize(summaryModel);
  const maxTokens = Math.max(1_000, Math.min(SUMMARY_MAX_TOKENS, reservedForOutput));
  const prompt = NO_TOOLS_PREAMBLE + BASE_COMPACT_PROMPT + extraInstruction + SHORTER_SUMMARY_INSTRUCTION;
  const inputBudget = getEffectiveContextWindowSize(summaryModel) - Math.ceil(prompt.length / 4);
  // A conversation that cannot fit the summary model's window leaves out
  // its earliest messages before the request, as after a refusal.
  let input = summaryInput(messages);
  while (summaryInputTokens(input) > inputBudget) {
    const next = withoutEarliest(input);
    if (next.length === 0) break;
    input = next;
  }
  let trims = 0;
  let shorter = false;
  for (;;) {
    debugLog("compact", "summary_request", {
      messageCount: input.length,
      inputTokens: summaryInputTokens(input),
      droppedMessages: messages.length - input.length,
      shorter,
      focus: focus ?? null,
      model: target.model ?? null,
      role: target.role.source,
    });

    let response: Awaited<ReturnType<typeof createMessage>>;
    try {
      response = await createMessage({
        model: target.model,
        ...(target.profile ? { profile: target.profile } : {}),
        maxTokens,
        system:
          NO_TOOLS_PREAMBLE + BASE_COMPACT_PROMPT + extraInstruction + (shorter ? SHORTER_SUMMARY_INSTRUCTION : ""),
        messages: [
          markMessageSource(
            { role: "user", content: `Conversation to summarize:\n${JSON.stringify(input)}` },
            "compaction_input",
          ),
        ],
        ...(options.signal ? { signal: options.signal } : {}),
        trace: { purpose: "compaction", role: target.role, requestId: target.requestId },
      });
    } catch (error) {
      if (!isPromptTooLongError(error) || trims >= MAX_SUMMARY_TRIMS || options.signal?.aborted) throw error;
      const next = withoutEarliest(input);
      if (next.length === 0) throw error;
      debugLog("compact", "summary_too_long", { dropped: input.length - next.length, trims: trims + 1 });
      input = next;
      trims++;
      continue;
    }

    const text = response.content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("\n")
      .trim();
    const extracted = extractSummary(text, response.stopReason);

    debugLog("compact", "summary_response", {
      stopReason: response.stopReason,
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      responseLength: text.length,
      ...("summary" in extracted ? { summaryLength: extracted.summary.length } : { problem: extracted.problem }),
    });

    if ("summary" in extracted) {
      const droppedMessages = messages.length - input.length;
      const note =
        droppedMessages > 0
          ? `The earliest ${droppedMessages} messages did not fit in the summary request and are not covered by this summary.\n\n`
          : "";
      return { summary: note + extracted.summary, droppedMessages };
    }
    if (shorter) throw new Error(`Compaction failed: ${extracted.problem} twice. The conversation is unchanged.`);
    shorter = true;
  }
}

/**
 * Clear old tool results when the conversation reaches the micro-compaction
 * threshold or has been idle (unless the Agent turns `compaction.microcompact`
 * off), then summarize the conversation when `force` is set or, with
 * `compaction.auto` on, when it reaches the auto-compaction threshold.
 */
export async function compactMessages(
  messages: MessageParam[],
  focus?: string,
  options: CompactionCheckOptions = {},
): Promise<CompactionResult> {
  // Without a record of its own the caller gets the cleared conversation back.
  const cleared = options.cleared ?? new ClearedContent();
  const sentBefore = modelView(messages, cleared);
  const before = {
    ...buildTokenBudgetSnapshot(sentBefore, {
      usage: options.usage,
      usageAnchorIndex: options.usageAnchorIndex,
      systemPrompt: options.systemPrompt,
      ...(options.model ? { model: options.model } : {}),
    }),
    // Clearing since the last response is not in its usage yet.
    estimatedConversationTokens: estimateSentTokens(messages, cleared, options),
  };
  const model = options.model ?? harnessSetting<string>("model.main");
  const microReason = harnessSetting<boolean>("compaction.microcompact")
    ? microCompactReason(before.estimatedConversationTokens, model, options.idleMs)
    : undefined;
  const sizeBefore = cleared.size;
  const compactedToolIds = microReason ? clearOldContent(messages, cleared) : [];
  const microChanged = cleared.size > sizeBefore;
  const microCompacted = microChanged ? modelView(messages, cleared) : sentBefore;

  // The last request's usage counts the old messages at their old size: take
  // off what clearing saved.
  const saved = microChanged
    ? roughTokenCountEstimationForMessages(sentBefore) - roughTokenCountEstimationForMessages(microCompacted)
    : 0;
  cleared.addUnsentSavings(saved);
  const budget = { ...before, estimatedConversationTokens: Math.max(0, before.estimatedConversationTokens - saved) };
  const microcompactResult = { compactedToolIds };

  debugLog("compact", "budget_check", {
    originalMessageCount: messages.length,
    microReason: microReason ?? null,
    didMicroCompact: microChanged,
    compactedToolIds,
    savedTokens: saved,
    usageAnchorIndex: options.usageAnchorIndex ?? null,
    estimatedConversationTokens: budget.estimatedConversationTokens,
    autoCompactThreshold: budget.autoCompactThreshold,
    manualCompactThreshold: budget.manualCompactThreshold,
  });
  if (microChanged) {
    recordDecision("compaction", () => ({
      source: "compaction",
      outcome: "compacted",
      reason: microReason === "idle" ? "idle" : "threshold reached",
      detail: {
        trigger: "micro",
        strategy: "built-in",
        messagesBefore: messages.length,
        messagesAfter: messages.length,
        tokensBefore: before.estimatedConversationTokens,
        threshold: getMicroCompactThreshold(model),
        clearedResults: compactedToolIds.length,
      },
    }));
  }

  const autoCompact = harnessSetting<boolean>("compaction.auto");
  if (!options.force && (!autoCompact || budget.estimatedConversationTokens < budget.autoCompactThreshold)) {
    debugLog("compact", "skip_full_compact", {
      reason: autoCompact ? "below_auto_threshold" : "auto_compaction_off",
      estimatedConversationTokens: budget.estimatedConversationTokens,
      autoCompactThreshold: budget.autoCompactThreshold,
    });

    // The conversation needs no marker for clearing, and one at its end
    // would read as the start of the model's reply.
    return { messages: options.cleared ? messages : microCompacted, didCompact: false, didMicroCompact: microChanged };
  }

  const result = await fullCompaction(microCompacted, focus, options, {
    budget,
    compactedToolIds: microcompactResult.compactedToolIds,
    originalMessageCount: messages.length,
    didMicroCompact: microChanged,
  });
  // The summary and the kept messages replace the conversation, cleared notes included.
  if (result.didCompact) cleared.reset();
  return result;
}

/**
 * Replace the conversation by a summary and the recent messages. Every full
 * compaction goes through here, whatever started it: automatic compaction,
 * `/compact`, and compaction after a prompt-too-long error. The runtime's
 * strategy makes the summary when it has one; the built-in summary request
 * otherwise. Either way the result is the summary message, the boundary
 * marker, and the messages kept after it.
 */
async function fullCompaction(
  microCompacted: MessageParam[],
  focus: string | undefined,
  options: CompactionCheckOptions,
  context: {
    budget: ReturnType<typeof buildTokenBudgetSnapshot>;
    compactedToolIds: string[];
    originalMessageCount: number;
    didMicroCompact: boolean;
  },
): Promise<CompactionResult> {
  // Carry loaded-tool state across the boundary before the history is
  // replaced by the summary.
  const discoveredTools = [...extractDiscoveredToolNames(microCompacted)].sort();
  const assemble = (summary: string, tail: MessageParam[]): MessageParam[] => [
    markMessageSource(
      {
        role: "user",
        content: `This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\n${summary}${tail.length > 0 ? "\n\nRecent messages are preserved verbatim." : ""}`,
      },
      "compaction_summary",
    ),
    makeCompactBoundary({
      compactType: focus ? "manual" : "auto",
      reason: focus,
      originalMessageCount: microCompacted.length,
      compactedToolIds: context.compactedToolIds,
      ...(discoveredTools.length > 0 ? { discoveredTools } : {}),
    }),
    ...tail,
  ];

  const trigger = options.trigger ?? (focus ? "manual" : "auto");
  const strategy = activeCompactionStrategy();
  // Nothing to summarize: the strategy is not called and no compaction starts.
  if (strategy && microCompacted.length === 0) {
    return { messages: microCompacted, didCompact: false, didMicroCompact: false };
  }
  const lifecycle = beginCompaction(trigger, microCompacted);
  const started = performance.now();
  // The summary request's id, so the decision names it.
  const summaryRequestId = strategy ? undefined : randomUUID();
  let droppedForSummary = 0;
  const record = (outcome: "compacted" | "failed", messagesAfter?: number, error?: unknown) =>
    recordDecision("compaction", () => ({
      source: "compaction",
      outcome,
      durationMs: Math.round(performance.now() - started),
      ...(summaryRequestId ? { requestId: summaryRequestId } : {}),
      ...(focus ? { reason: "instructions given" } : {}),
      ...(error !== undefined ? { error: (error instanceof Error ? error.message : String(error)).slice(0, 500) } : {}),
      detail: {
        trigger,
        strategy: strategy ? strategy.id : "built-in",
        messagesBefore: microCompacted.length,
        ...(messagesAfter !== undefined ? { messagesAfter } : {}),
        tokensBefore: context.budget.estimatedConversationTokens,
        threshold: context.budget.autoCompactThreshold,
        ...(droppedForSummary ? { droppedForSummary } : {}),
      },
    }));
  const compaction = {
    done(compacted: readonly MessageParam[], summary?: string) {
      record("compacted", compacted.length);
      lifecycle.done(compacted, summary);
    },
    failed(error: unknown): never {
      record("failed", undefined, error);
      return lifecycle.failed(error);
    },
  };
  if (strategy) {
    const strategySystemPromptTokens = options.systemPrompt ? estimateSystemPromptTokens(options.systemPrompt) : 0;
    const outcome = await runCompactionStrategy(strategy, {
      messages: microCompacted,
      trigger,
      ...(focus !== undefined ? { instructions: focus } : {}),
      budget: {
        tokens: context.budget.estimatedConversationTokens,
        systemPromptTokens: strategySystemPromptTokens,
        maxTokens: context.budget.autoCompactThreshold,
        contextWindow: context.budget.contextWindow,
        keepRecentMessages: keepRecentMessages(),
      },
      ...(options.signal ? { signal: options.signal } : {}),
      cwd: options.cwd ?? runtimeWorkspace(),
      assemble: (output) => assemble(output.summary, output.messages),
    }).catch(compaction.failed);
    compaction.done(outcome.compacted, outcome.output.summary);
    return {
      messages: outcome.compacted,
      summary: outcome.output.summary,
      didCompact: true,
      didMicroCompact: context.didMicroCompact,
      strategy: outcome.report,
    };
  }

  const { summary: summaryText, droppedMessages } = await summarizeMessages(
    microCompacted,
    focus,
    options,
    summaryRequestId,
  ).catch(compaction.failed);
  droppedForSummary = droppedMessages;
  const desiredTailCount = keepRecentMessages();
  const tailStart =
    microCompacted.length <= desiredTailCount
      ? microCompacted.length // short conversation: summary covers everything, no tail
      : findPreservedTailStart(microCompacted, desiredTailCount);
  // The files and plan the summarized messages worked from, as they are now.
  const restored = await restoreWorkingState(microCompacted.slice(0, tailStart), microCompacted.slice(tailStart), {
    cwd: options.cwd ?? runtimeWorkspace(),
    autoCompactThreshold: context.budget.autoCompactThreshold,
    ...(options.planItems ? { planItems: options.planItems } : {}),
    planFile: existingPlan,
  }).catch(() => undefined);
  const summary = restored ? `${summaryText}\n\n${restored}` : summaryText;
  // The kept messages can hold tool results large enough that the summary
  // frees nothing: drop them, oldest first, until the result fits the budget
  // the compaction has to reach.
  const systemPromptTokens = options.systemPrompt ? estimateSystemPromptTokens(options.systemPrompt) : 0;
  const overBudget = (candidate: MessageParam[]) =>
    roughTokenCountEstimationForMessages(candidate) + systemPromptTokens > context.budget.autoCompactThreshold;
  let start = tailStart;
  let compacted = assemble(summary, microCompacted.slice(start));
  while (start < microCompacted.length && overBudget(compacted)) {
    start = nextSmallerTailStart(microCompacted, start);
    compacted = assemble(summary, microCompacted.slice(start));
  }
  const tail = microCompacted.slice(start);

  debugLog("compact", "full_compact_applied", {
    focus: focus ?? null,
    tailStart,
    droppedForBudget: start - tailStart,
    preservedTailCount: tail.length,
    stillOverBudget: overBudget(compacted),
    originalMessageCount: context.originalMessageCount,
    compactedMessageCount: compacted.length,
  });
  compaction.done(compacted, summary);

  return {
    messages: compacted,
    summary,
    didCompact: true,
    didMicroCompact: context.didMicroCompact,
  };
}
