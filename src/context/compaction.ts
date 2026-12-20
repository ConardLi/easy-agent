import { createMessage } from "../services/api/streaming.js";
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
  roughTokenCountEstimationForMessages,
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

export const OLD_TOOL_RESULT_PLACEHOLDER = "[Old tool result content cleared]";
const MICROCOMPACT_MIN_MESSAGES = 10;
const COMPACTABLE_TOOLS = new Set(["Read", "Grep", "Glob", "Bash", "Edit", "Write"]);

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
  compactType: "auto" | "manual" | "micro";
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

function microCompactMessage(message: MessageParam): { message: MessageParam; compactedToolIds: string[] } {
  if (!isContentBlocks(message.content)) {
    return { message, compactedToolIds: [] };
  }

  const compactedToolIds: string[] = [];
  const nextContent = message.content.map((block) => {
    // Historical images (e.g. a screenshot the user pasted, or an old Read
    // of an image) are heavy. Outside the recent-message window we collapse
    // them to a `[image]` text marker so the conversation stays coherent
    // without re-sending the bytes every turn.
    if (block.type === "image") {
      return { type: "text" as const, text: "[image]" };
    }

    if (block.type !== "tool_result") {
      return block;
    }

    const binaryReplacement = microCompactToolResultContent(block.content);
    if (binaryReplacement) {
      compactedToolIds.push(block.tool_use_id);
      return { ...block, content: binaryReplacement };
    }

    if (typeof block.content !== "string") {
      return block;
    }

    const toolName = block.content.match(/^([A-Za-z0-9_-]+):/)?.[1] ?? null;
    if (!toolName || !COMPACTABLE_TOOLS.has(toolName)) {
      return block;
    }

    compactedToolIds.push(block.tool_use_id);
    return { ...block, content: OLD_TOOL_RESULT_PLACEHOLDER };
  });

  return {
    message: { ...message, content: nextContent },
    compactedToolIds,
  };
}

/** Recent messages compaction keeps as they are (`compaction.keepRecentMessages`). */
function keepRecentMessages(): number {
  return harnessSetting<number>("compaction.keepRecentMessages");
}

/** Clear old tool results and images, keeping the Agent's number of recent messages as they are. */
export function microCompactMessages(messages: MessageParam[]): {
  messages: MessageParam[];
  compactedToolIds: string[];
} {
  if (messages.length < MICROCOMPACT_MIN_MESSAGES) {
    return { messages, compactedToolIds: [] };
  }

  const keepRecent = keepRecentMessages();
  const compactedToolIds: string[] = [];
  const nextMessages = messages.map((message, index) => {
    if (index >= messages.length - keepRecent) {
      return message;
    }

    const result = microCompactMessage(message);
    compactedToolIds.push(...result.compactedToolIds);
    return result.message;
  });

  return { messages: nextMessages, compactedToolIds };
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

async function summarizeMessages(
  messages: MessageParam[],
  focus: string | undefined,
  options: Pick<CompactionCheckOptions, "model" | "cwd" | "signal">,
  requestId?: string,
): Promise<string> {
  const extraInstruction = focus ? `\n\n## Compact Instructions\n${focus}` : "";
  const target = await resolveSideRequestModel("compaction", options.model, options.cwd, requestId);
  debugLog("compact", "summary_request", {
    messageCount: messages.length,
    focus: focus ?? null,
    model: target.model ?? null,
    role: target.role.source,
  });

  const response = await createMessage({
    model: target.model,
    ...(target.profile ? { profile: target.profile } : {}),
    maxTokens: 8000,
    system: NO_TOOLS_PREAMBLE + BASE_COMPACT_PROMPT + extraInstruction,
    messages: [
      markMessageSource(
        { role: "user", content: `Conversation to summarize:\n${JSON.stringify(messages, null, 2)}` },
        "compaction_input",
      ),
    ],
    ...(options.signal ? { signal: options.signal } : {}),
    trace: { purpose: "compaction", role: target.role, requestId: target.requestId },
  });

  const text = response.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n")
    .trim();

  debugLog("compact", "summary_response", {
    stopReason: response.stopReason,
    inputTokens: response.usage.input_tokens,
    outputTokens: response.usage.output_tokens,
    summaryLength: text.length,
  });

  return text;
}

/**
 * Clear old tool results (unless the Agent turns `compaction.microcompact`
 * off), then summarize the conversation when `force` is set or, with
 * `compaction.auto` on, when it reaches the auto-compaction threshold.
 */
export async function compactMessages(
  messages: MessageParam[],
  focus?: string,
  options: CompactionCheckOptions = {},
): Promise<CompactionResult> {
  const microcompactResult = harnessSetting<boolean>("compaction.microcompact")
    ? microCompactMessages(messages)
    : { messages, compactedToolIds: [] };
  const microCompacted = microcompactResult.messages;
  const microChanged = JSON.stringify(microCompacted) !== JSON.stringify(messages);

  const budget = buildTokenBudgetSnapshot(microCompacted, {
    usage: options.usage,
    usageAnchorIndex: options.usageAnchorIndex,
    systemPrompt: options.systemPrompt,
  });

  debugLog("compact", "budget_check", {
    originalMessageCount: messages.length,
    microMessageCount: microCompacted.length,
    didMicroCompact: microChanged,
    compactedToolIds: microcompactResult.compactedToolIds,
    usageAnchorIndex: options.usageAnchorIndex ?? null,
    estimatedConversationTokens: budget.estimatedConversationTokens,
    autoCompactThreshold: budget.autoCompactThreshold,
    manualCompactThreshold: budget.manualCompactThreshold,
  });

  const autoCompact = harnessSetting<boolean>("compaction.auto");
  if (!options.force && (!autoCompact || budget.estimatedConversationTokens < budget.autoCompactThreshold)) {
    debugLog("compact", "skip_full_compact", {
      reason: autoCompact ? "below_auto_threshold" : "auto_compaction_off",
      estimatedConversationTokens: budget.estimatedConversationTokens,
      autoCompactThreshold: budget.autoCompactThreshold,
    });

    return {
      messages: microChanged
        ? [
            ...microCompacted,
            makeCompactBoundary({
              compactType: "micro",
              originalMessageCount: messages.length,
              compactedToolIds: microcompactResult.compactedToolIds,
            }),
          ]
        : microCompacted,
      didCompact: false,
      didMicroCompact: microChanged,
    };
  }

  return fullCompaction(microCompacted, focus, options, {
    budget,
    compactedToolIds: microcompactResult.compactedToolIds,
    originalMessageCount: messages.length,
    didMicroCompact: microChanged,
  });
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

  const summary = await summarizeMessages(microCompacted, focus, options, summaryRequestId).catch(compaction.failed);
  const desiredTailCount = keepRecentMessages();
  const tailStart =
    microCompacted.length <= desiredTailCount
      ? microCompacted.length // short conversation: summary covers everything, no tail
      : findPreservedTailStart(microCompacted, desiredTailCount);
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
