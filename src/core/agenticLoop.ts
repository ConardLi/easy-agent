/**
 * Agentic Loop — Core loop orchestration for one user query.
 */

import { getAutoReviewStatus } from "../permissions/autoModeState.js";
import { currentDispatch } from "./sessionControl.js";
import { randomUUID } from "node:crypto";
import type { MessageParam } from "@anthropic-ai/sdk/resources/messages.js";
import {
  checkPermission,
  loadPermissionSettings,
  type PermissionDecision,
  type PermissionMode,
  type PermissionRequest,
  type PermissionRuleSet,
  type PermissionSettings,
} from "../permissions/permissions.js";
import { isReadOnlyCommand } from "../tools/bashReadOnlyAnalysis.js";
import { streamMessage } from "../services/api/streaming.js";
import { featureSettingsOf } from "../config/features.js";
import { getFlagSettings } from "../config/sources.js";
import { activeHarness, harnessFor, harnessSetting, refreshHarness } from "../harness/active.js";
import { harnessValue } from "../harness/resolve.js";
import { effectiveModelMetadata } from "../config/modelMetadata.js";
import { toolConfigOf } from "../harness/selection.js";
import { DEFAULT_MAX_TOKENS, ESCALATED_MAX_TOKENS, MAX_OUTPUT_TOKENS_RECOVERY_LIMIT } from "../services/api/client.js";
import { requestTokenLimit } from "../services/api/providers/reasoning.js";
import type { QuerySource } from "../services/api/withRetry.js";
import {
  ClearedContent,
  compactMessages,
  estimateSentTokens,
  getMicroCompactThreshold,
  modelView,
} from "../context/compaction.js";
import type { CompactionStrategyReport } from "../context/compactionStrategy.js";
import { emitPermissionDecided } from "../hooks/lifecycle.js";
import { findToolByName, toolOffByAgent } from "../tools/index.js";
import { hasValidToolInputSchema, validateToolInput } from "../tools/inputValidation.js";
import {
  toolInvocationError,
  SHELL_OUTCOME,
  truncateToolResult,
  type Tool,
  type ToolContext,
  type ToolResult,
} from "../tools/Tool.js";
import { appendTextToContent, prependTextToContent } from "../tools/contentBlocks.js";
import { resolveProfile, getProfileBaseURL } from "../services/api/providers/profile.js";
import { hasPendingMcpServers } from "../services/mcp/registry.js";
import { buildSchemaNotSentHint, prepareToolSearchRequest } from "../utils/toolSearch.js";
import { openPlanText, PLAN_REMINDER_PREFIX, PlanReminderTracker } from "./planReminder.js";
import { ProgressReminder } from "./progressReminder.js";
import { activateConditionalSkillsForPaths, extractToolFilePaths } from "../services/skills/conditional.js";
import { getAutoCompactThreshold, getTokenCountFromUsage, tokenCountWithEstimation } from "../utils/tokens.js";
import { FILE_HISTORY_TOOLS, fileHistoryTrackEdit } from "../session/fileHistory.js";
import { setToolStatus } from "../state/toolStatusStore.js";
import * as path from "node:path";
import { calculateTokenWarningState, isAutoCompactEnabled, type TokenWarningResult } from "../context/autoCompact.js";
import type { ContentBlock, TextBlock, ToolUseBlock, Usage } from "../types/message.js";
import { runPreToolUseHooks, runPostToolUseHooks, runStopHooks, runSubagentStopHooks } from "../hooks/index.js";
import { runInRequestFrame } from "../trace/requestTrace.js";
import { recordDecision, summarizeInput } from "../trace/decisions.js";
import type { PermissionDecisionDetail } from "../trace/decisionTypes.js";
import { RepeatedFailures } from "./repeatedFailures.js";
import { markMessageSource } from "./messageSources.js";

/** Default tool-turn limit for one request; Headless runs keep this value. */
export const MAX_TOOL_TURNS = 50;
/** Default for the interactive REPL, where the user can continue after the limit. */
export const INTERACTIVE_MAX_TOOL_TURNS = 200;

/**
 * When a larger output budget is unavailable or was already tried,
 * ask the model to resume from the cut point. The
 * wording is load-bearing: it stops the model from apologizing / recapping
 * (which would waste the very tokens we're trying to conserve).
 */
const MAX_OUTPUT_TOKENS_RECOVERY_PROMPT =
  "Output token limit hit. Resume directly — no apology, no recap of what you were doing. " +
  "Pick up mid-thought if that is where the cut happened. Break remaining work into smaller pieces.";

/** A soft target for the next step. The provider limit and session effort stay fixed. */
function recoveryBudget(limit: number, allowStep: boolean): string {
  const step = Math.max(1, Math.min(512, Math.floor(limit / 4)));
  return (
    `Each response is limited to ${limit} output tokens. This request is for one small step only. Reason briefly (under ${step} tokens) and reserve room for the action. Do not work out the whole solution yet. ` +
    (allowStep
      ? "If a change was requested and authorized, implement a small, testable part first. Respect the stated limits. Complete remaining cases in later steps before delivery. If state is uncertain, check it first. "
      : "Check just one missing fact or give the answer if ready. ")
  );
}

/** Only consecutive empty replies warrant a different strategy. The retry
 * budget spans the whole turn, including cutoffs with a usable draft. */
function stepwiseRecovery(
  attempts: number,
  consecutive: number,
  progress: ProgressReminder,
  allowEditHint: boolean,
): string {
  const last = attempts === MAX_OUTPUT_TOKENS_RECOVERY_LIMIT;
  if (consecutive === 1 && !progress.observation.uncertainEffects) {
    if (last) return emptyOutputRecovery(attempts - 1);
    const next =
      allowEditHint && progress.canFocus
        ? "For an authorized change, implement one small part you understand, then check it. For a read-only task, check just the missing fact."
        : "Resolve one uncertainty with a short, permitted check if needed. Keep read-only work read-only.";
    return `Output token limit hit. No visible answer or action arrived. The limit applies to each response separately. Do not restart the full analysis. ${next} Keep this step brief. You can continue after the result. If ready, give the requested answer directly.`;
  }

  const { revision, uncertainEffects } = progress.observation;
  const goal = last ? "This is the last continuation." : "Act on a single example or fact now.";
  let next = "Answer from the evidence or check just one missing fact.";
  if (uncertainEffects) {
    next =
      "An earlier action may have taken effect. Check the target state first without changing it. Do not repeat the action.";
    if (consecutive === 1) next += " Use a short read-only check of the actual target before any further experiments.";
    if (allowEditHint) next += " Once confirmed, make only a still-needed, authorized change.";
  } else if (revision) {
    next =
      "An edit already succeeded. Check one outstanding requirement against the latest version. Do not repeat the edit.";
  } else if (allowEditHint && progress.canFocus) {
    next =
      "Use the existing read results. If the user requested a change and the target is clear, make one small edit within the permitted scope now. Otherwise answer from the evidence.";
  }
  return `Output token limit hit. ${goal} ${next} Keep read-only work read-only. If blocked, state the specific gap briefly.`;
}

function emptyOutputRecovery(attempt: number): string {
  if (attempt === MAX_OUTPUT_TOKENS_RECOVERY_LIMIT - 1)
    return "Output token limit hit. This is the last continuation. Give a brief answer based on verified progress and identify any unfinished work.";
  if (attempt > 0)
    return "Output token limit hit. Work through a single example now. Use a short tool call to check it if needed, then proceed incrementally.";
  return "Output token limit hit. No visible answer or tool call arrived. Skip the recap. Choose one small next step and call the tool directly, or give a concise answer if no tool is needed.";
}

export type LoopTerminationReason = "completed" | "aborted" | "model_error" | "max_turns" | "blocking_limit";

export interface LoopState {
  messages: MessageParam[];
  turnCount: number;
  aborted: boolean;
}

export interface ToolExecutionResult {
  toolUseId: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  result: ToolResult;
}

export type AgenticLoopEvent =
  | { type: "text"; text: string }
  | { type: "thinking_start" }
  | { type: "thinking_delta"; thinking: string }
  | { type: "thinking_done"; thinking: string; signature?: string }
  | { type: "redacted_thinking"; data: string }
  | { type: "tool_use_start"; id: string; name: string }
  /** A fragment of a tool call's input JSON while the model streams it; the fragments in order make up the input. */
  | { type: "tool_use_input"; id: string; partial_json: string }
  | { type: "permission_request"; request: PermissionRequest }
  | {
      type: "tool_use_done";
      id: string;
      name: string;
      input: Record<string, unknown>;
      result: ToolResult;
    }
  | { type: "assistant_message"; message: MessageParam }
  | { type: "tool_result_message"; message: MessageParam }
  | { type: "turn_complete"; reason: LoopTerminationReason; turnCount: number; stopMessage?: string }
  | { type: "token_warning"; warning: TokenWarningResult }
  | {
      /**
       * Surfaced while the API layer is backing off before
       * re-issuing a request after a transient failure (429 / 5xx / network).
       * Lets the UI show "Retrying in Xs… (attempt N/M)".
       */
      type: "api_retry";
      attempt: number;
      maxRetries: number;
      delayMs: number;
      message: string;
    }
  | {
      /**
       * The loop is about to re-run the current turn from scratch —
       * after an output budget increase, a transient stream interruption,
       * or reactive compaction triggered by a prompt-too-long error. The UI uses
       * this to clear any partially-streamed text so the re-run renders
       * cleanly instead of concatenating onto the truncated output.
       */
      type: "stream_restart";
      reason: "max_tokens_escalation" | "reactive_compact" | "stream_retry";
    }
  | {
      /**
       * Emitted right after the per-turn streaming API call resolves and
       * the loop has folded the response usage into its running totals.
       * `turnUsage` is just this turn's usage; `cumulativeUsage` is
       * everything spent in this `query()` invocation so far.
       *
       * The parent QueryEngine has its own `usage_updated` event for the
       * top-level loop's bookkeeping; this one exists so sub-agent
       * runners (`runChildAgent`) can publish live token counts to the
       * UI store while the sub-agent is still mid-flight (the per-agent
       * "28.0k tokens" line).
       */
      type: "turn_usage";
      turnUsage: Usage;
      cumulativeUsage: Usage;
      turnCount: number;
    }
  | {
      /**
       * The loop compacted the conversation before a request because it grew
       * within one turn: old tool results cleared at the clearing threshold
       * (`didCompact` false; the messages are unchanged and the model is
       * sent them cleared) or the history summarized at the auto-compaction
       * threshold.
       * `messages` is the conversation from here on.
       */
      type: "context_compacted";
      messages: MessageParam[];
      didCompact: boolean;
      summary?: string;
      strategy?: CompactionStrategyReport;
    }
  | { type: "error"; error: Error };

export interface AgenticLoopResult {
  state: LoopState;
  usage: Usage;
  lastCallUsage: Usage;
  reason: LoopTerminationReason;
}

export interface QueryParams {
  messages: MessageParam[];
  systemPrompt?: string;
  /**
   * Tool objects (not API params): the loop shapes them per request via
   * `prepareToolSearchRequest`, which needs `shouldDefer` / `isMcp` /
   * `alwaysLoad` to decide which schemas actually go on the wire.
   */
  tools?: Tool[];
  /** Dynamic tool list getter — called on each API iteration to reflect mode changes. */
  getTools?: () => Tool[];
  model: string;
  abortSignal?: AbortSignal;
  toolContext: ToolContext;
  maxTurns?: number;
  /** Optional user-side messages that arrive while a sub-agent is running. */
  beforeModelCall?: () => Promise<MessageParam[]>;
  /**
   * Foreground (user waiting) vs background (sub-agent / summary).
   * Threaded into the streaming layer so 529 capacity overloads are retried
   * for foreground turns and dropped fast for background ones. Defaults to
   * foreground when unset.
   */
  querySource?: QuerySource;
  permissionMode?: PermissionMode;
  permissionSettings?: PermissionSettings;
  sessionPermissionRules?: PermissionRuleSet;
  onPermissionRequest?: (request: PermissionRequest) => Promise<PermissionDecision>;
  /**
   * Headless flag.
   *
   * When true, any tool call that resolves to `behavior: "ask"` is
   * auto-denied WITHOUT invoking `onPermissionRequest`. Callers may still
   * pass `onPermissionRequest`, but the agentic loop short-circuits
   * before it can fire, with a richer denial message that gives the
   * model workaround guidance instead of "user rejected".
   *
   * Set to true for backgrounded sub-agents (no UI to ask) and any other
   * non-interactive execution context.
   */
  shouldAvoidPermissionPrompts?: boolean;
  /**
   * When set, the loop fires SubagentStop hooks (with the
   * supplied id + type) instead of Stop hooks at the end of the
   * conversation. The top-level main agent
   * leaves this undefined; runChildAgent + runAsyncAgent pass their
   * own id + type so SubagentStop hooks fire per-agent.
   */
  subagentInfo?: { agentId: string; agentType: string; readOnlyShell?: boolean };
  /** Do not apply modelRoles when the caller/user selected a model explicitly. */
  explicitModel?: boolean;
  /**
   * The conversation's record of old tool results cleared to save context;
   * the model is sent the conversation with them cleared. A run without one
   * keeps its own.
   */
  clearedContent?: ClearedContent;
}

export interface RunToolsOptions {
  failures?: RepeatedFailures;
  /** Built-in exploration cannot run arbitrary shell commands, even with approval. */
  readOnlyShell?: boolean;
  /** The sub-agent whose calls these are; lifecycle hook events carry it. */
  agent?: { id: string; type: string };
  permissionMode?: PermissionMode;
  permissionSettings?: PermissionSettings;
  sessionPermissionRules?: PermissionRuleSet;
  onPermissionRequest?: (request: PermissionRequest) => Promise<PermissionDecision>;
  /** See RunQueryParams.shouldAvoidPermissionPrompts. */
  shouldAvoidPermissionPrompts?: boolean;
  /** Effective per-request ToolSearch state; gates deferred-schema retry hints. */
  toolSearchEnabled?: boolean;
  /**
   * Conversation so far (before the current tool-use action). Threaded into
   * `checkPermission` so the Auto Mode classifier can infer user intent,
   * and into the deferred-schema hint for invalid tool input.
   */
  conversationMessages?: MessageParam[];
  /** Active model handle, forwarded to the Auto Mode classifier. */
  model?: string;
  /**
   * The tool pool offered to the model this turn. Used by the deferred-tool
   * hint to confirm ToolSearch is actually callable before pointing at it.
   */
  availableTools?: readonly Tool[];
}

/**
 * Maximum number of concurrency-safe tools to run in parallel within a
 * single batch. High enough to amortize a fan-out across many sub-agents,
 * low enough that the OS doesn't choke on subprocess explosions.
 */
const MAX_TOOL_USE_CONCURRENCY = 10;

/**
 * Extract the joined plain-text from an assistant message's content
 * blocks. Used as the `last_assistant_message` payload for Stop /
 * SubagentStop hooks. Returns `undefined` when there's no text at
 * all (e.g. a turn whose entire output is tool_use blocks).
 */
function extractLastAssistantText(content: ContentBlock[]): string | undefined {
  const text = content
    .filter((block): block is TextBlock => block.type === "text")
    .map((block) => block.text)
    .join("\n")
    .trim();
  return text.length > 0 ? text : undefined;
}

/**
 * Build the denial message used when a backgrounded sub-agent (or any
 * other headless context) hits an "ask" rule. The message has to:
 *
 *   - Tell the model WHY it was denied (no UI), so it doesn't keep
 *     retrying with the same tool.
 *   - Tell it what it CAN do (try alternative tools) — but not in
 *     malicious / bypass-the-intent ways.
 *   - Tell it to STOP and report back when the capability is essential.
 *
 * Kept to a couple of sentences so the tool_result stays lean.
 */
function buildHeadlessDenialMessage(toolName: string): string {
  return (
    `Permission to use ${toolName} has been denied: this sub-agent is ` +
    `running in the background and cannot prompt the user for approval. ` +
    `You may attempt to accomplish this action with other tools that don't ` +
    `require approval, but do NOT try to bypass the denial in ways that ` +
    `defeat its intent. If this capability is essential to complete the ` +
    `task, STOP and report the blocked action in your final summary so the ` +
    `user can either pre-approve the tool or run the task in the foreground.`
  );
}

interface ToolBatch {
  isConcurrencySafe: boolean;
  blocks: ToolUseBlock[];
}

/**
 * Partition the assistant's tool_use blocks into ordered batches.
 *
 * Consecutive concurrency-safe blocks coalesce into one parallel
 * batch; everything else becomes its own singleton batch (which the
 * runner will execute serially).
 *
 * Crucially we MUST keep the original block order across batches so
 * the `executions` array we hand back, and therefore the
 * `tool_use_done` events the agentic loop yields, line up with the
 * order the model's tool_use blocks appeared in the assistant message
 * (the API also requires tool_results to follow that order).
 */
function partitionToolCalls(blocks: ToolUseBlock[], availableTools?: readonly Tool[]): ToolBatch[] {
  const batches: ToolBatch[] = [];
  for (const block of blocks) {
    const tool = availableTools
      ? availableTools.find((candidate) => candidate.name === block.name)
      : findToolByName(block.name);
    const validated = tool ? validateToolInput(tool, block.input) : undefined;
    let safe = false;
    if (tool && validated?.ok) {
      try {
        safe = tool.isConcurrencySafe?.(validated.input) === true;
      } catch {
        safe = false;
      }
    }
    const last = batches[batches.length - 1];
    if (safe && last?.isConcurrencySafe) {
      last.blocks.push(block);
    } else {
      batches.push({ isConcurrencySafe: safe, blocks: [block] });
    }
  }
  return batches;
}

interface RunOneToolReturn {
  denied?: boolean;
  execution: ToolExecutionResult;
  permissionRequest?: PermissionRequest;
}

/** Track each completion immediately, without waiting for parallel siblings. */
async function runOneToolBlock(
  block: ToolUseBlock,
  context: ToolContext,
  options: RunToolsOptions,
): Promise<RunOneToolReturn> {
  const dispatch = currentDispatch();
  const outcome = await executeToolBlock(block, context, options);
  if (dispatch) {
    const status = outcome.execution.result;
    dispatch.step(
      block,
      !status.isError
        ? "completed"
        : context.abortSignal?.aborted || dispatch.cancelled
          ? "interrupted"
          : outcome.denied
            ? "denied"
            : "failed",
    );
  }
  return outcome;
}

/**
 * Run one tool_use block end-to-end: name lookup, permission check,
 * the actual `tool.call()`, and result truncation. Pure of any
 * mutation outside its return value — the caller is responsible for
 * stitching the per-block results into the final `executions` /
 * `toolResults` / `permissionRequests` arrays in the correct order.
 *
 * Extracted from the old monolithic `runTools` body so that batches
 * of concurrency-safe blocks can be fanned out via `Promise.all`
 * without duplicating the permission + truncation + activation logic.
 */
async function executeToolBlock(
  block: ToolUseBlock,
  context: ToolContext,
  options: RunToolsOptions,
): Promise<RunOneToolReturn> {
  const dispatch = currentDispatch();
  // An approved plan can interrupt its own loop to implement in a fresh context.
  let approvedPlanExit = false;
  const stopped = () => dispatch?.cancelled || (context.abortSignal?.aborted && !approvedPlanExit);
  const cancelled = (): RunOneToolReturn => {
    dispatch?.step(block, "cancelled");
    return {
      execution: {
        toolUseId: block.id,
        toolName: block.name,
        toolInput: block.input as Record<string, unknown>,
        result: { isError: true, content: "Cancelled before execution." },
      },
    };
  };
  // Recheck synchronously after every await: a pause may land between two
  // parallel calls, during a hook, or while a permission answer is pending.
  while (dispatch?.paused && !stopped()) await dispatch.wait(context.abortSignal);
  if (stopped()) return cancelled();
  if (dispatch && block.name === "ConnectModel") {
    if (dispatch.modelSetupAttempted) {
      return {
        execution: {
          toolUseId: block.id,
          toolName: block.name,
          toolInput: block.input as Record<string, unknown>,
          result: {
            isError: true,
            content:
              "No additional connection checked. Report the first result and wait for the user to request another model.",
          },
        },
      };
    }
    dispatch.modelSetupAttempted = true;
  }
  dispatch?.step(block, "checking");
  const tool = options.availableTools
    ? options.availableTools.find((candidate) => candidate.name === block.name)
    : findToolByName(block.name);
  if (!tool) {
    const toolInput =
      block.input && typeof block.input === "object" && !Array.isArray(block.input)
        ? (block.input as Record<string, unknown>)
        : {};
    const offByAgent = toolOffByAgent(block.name);
    const result: ToolResult = {
      content: offByAgent
        ? `Error: Tool "${block.name}" is turned off for this Agent. ${offByAgent}`
        : `Error: Unknown tool "${block.name}"`,
      isError: true,
    };
    return {
      execution: { toolUseId: block.id, toolName: block.name, toolInput, result },
    };
  }

  const validated = validateToolInput(tool, block.input);
  if (!validated.ok) {
    const hint =
      options.toolSearchEnabled === false
        ? null
        : buildSchemaNotSentHint(tool, options.conversationMessages ?? [], options.availableTools ?? []);
    const content = `Invalid input for ${tool.name}: ${validated.message}`;
    const result: ToolResult = {
      content: hint ? appendTextToContent(content, hint) : content,
      isError: true,
    };
    return {
      execution: { toolUseId: block.id, toolName: block.name, toolInput: validated.input ?? {}, result },
    };
  }
  const toolInput = validated.input;
  if (
    options.readOnlyShell &&
    tool.name === "Bash" &&
    (toolInput.run_in_background ||
      toolInput.dangerouslyDisableSandbox ||
      typeof toolInput.command !== "string" ||
      !isReadOnlyCommand(toolInput.command))
  ) {
    return {
      denied: true,
      execution: {
        toolUseId: block.id,
        toolName: block.name,
        toolInput,
        result: {
          isError: true,
          content: "Explore only accepts read-only foreground Bash commands with the configured sandbox.",
        },
      },
    };
  }

  let effectUncertain = false;
  try {
    while (dispatch?.paused && !stopped()) await dispatch.wait(context.abortSignal);
    if (stopped()) return cancelled();
    // ─── PreToolUse hooks ──────────────────────────────────────────
    // Fire user-defined PreToolUse hooks BEFORE the permission check.
    // A hook can:
    //   - veto the tool call (blockingError → result becomes an error)
    //   - override the permission decision (allow / ask / deny)
    //   - inject additionalContext that we prepend to the tool_result
    const preOutcome = await runPreToolUseHooks({
      toolName: block.name,
      toolInput,
      toolUseId: block.id,
      cwd: context.cwd,
      signal: context.abortSignal,
    });

    if (preOutcome.blockingError) {
      const reason = preOutcome.blockingError;
      const result: ToolResult = {
        content: `Blocked by PreToolUse hook: ${reason}`,
        isError: true,
      };
      return {
        execution: { toolUseId: block.id, toolName: block.name, toolInput, result },
      };
    }

    while (dispatch?.paused && !stopped()) await dispatch.wait(context.abortSignal);
    if (stopped()) return cancelled();
    const liveMode = context.getPermissionMode?.() as PermissionMode | undefined;
    const effectiveMode = liveMode ?? options.permissionMode;
    let settings = options.permissionSettings;
    if (effectiveMode === "yolo" && settings) {
      // A running turn may still hold its original snapshot. Keep its
      // restrictions as well as any newer denials on the workspace.
      const latest = await loadPermissionSettings(context.cwd);
      settings = { ...latest, deny: [...new Set([...latest.deny, ...settings.deny])] };
    }
    let permission = await checkPermission({
      tool,
      input: toolInput,
      cwd: context.cwd,
      mode: effectiveMode,
      settings,
      sessionRules: options.sessionPermissionRules,
      shellCwd: context.shell?.cwd,
      messages: options.conversationMessages,
      model: options.model,
      ...(context.abortSignal ? { signal: context.abortSignal } : {}),
      ...(context.sessionId ? { sessionId: context.sessionId } : {}),
      toolUseId: block.id,
    });
    while (dispatch?.paused && !stopped()) await dispatch.wait(context.abortSignal);
    if (stopped()) return cancelled();
    const checkScope = effectiveMode === "yolo" ? context.validateYoloScope : undefined;
    const scopeChanged = "Permission scope changed. Review the current scope and confirm YOLO again.";
    if (checkScope && !(await checkScope())) {
      permission = {
        ...permission,
        behavior: "deny",
        reason: scopeChanged,
        resolution: { step: "yolo", path: ["yolo"] },
      };
    }
    const checkedBehavior = permission.behavior;
    const autoReview = permission.resolution?.step === "auto-classifier" ? getAutoReviewStatus() : undefined;

    // PreToolUse hook can override the rule-based decision via its
    // `permissionBehavior` output. `deny` we
    // handle above as `blockingError`; `allow` short-circuits the
    // permission flow; `ask` upgrades a would-be `allow` into a prompt.
    if (
      preOutcome.permissionBehavior === "allow" &&
      permission.behavior !== "deny" &&
      permission.resolution?.step !== "always-ask" &&
      permission.resolution?.step !== "plan-mode" &&
      !permission.resolution?.boundary
    ) {
      permission = {
        ...permission,
        behavior: "allow",
        reason: preOutcome.permissionDecisionReason || "Allowed by PreToolUse hook",
      };
    } else if (preOutcome.permissionBehavior === "ask" && permission.behavior !== "deny") {
      permission = {
        ...permission,
        behavior: "ask",
        reason: preOutcome.permissionDecisionReason || "PreToolUse hook requested approval",
      };
    }

    emitPermissionDecided(block, toolInput, permission, options.agent);
    const decided = permission;
    const recordPermission = (outcome: "allow" | "deny", answer?: PermissionDecisionDetail["answer"]) =>
      recordDecision("permission", () => ({
        source: "permissions",
        toolUseId: block.id,
        outcome,
        reason: decided.reason,
        input: summarizeInput(toolInput),
        ...(options.agent ? { agent: options.agent } : {}),
        detail: {
          tool: block.name,
          mode: effectiveMode ?? "default",
          checked: checkedBehavior,
          ...(autoReview ? { autoReview } : {}),
          ...(decided.resolution
            ? {
                step: decided.resolution.step,
                path: [...decided.resolution.path],
                ...(decided.resolution.rule ? { rule: { ...decided.resolution.rule } } : {}),
                ...(decided.resolution.source ? { stepSource: decided.resolution.source } : {}),
                ...(decided.resolution.boundary ? { boundary: { ...decided.resolution.boundary } } : {}),
              }
            : {}),
          ...(preOutcome.permissionBehavior === "allow" || preOutcome.permissionBehavior === "ask"
            ? { hook: preOutcome.permissionBehavior }
            : {}),
          ...(answer ? { answer } : {}),
        },
      }));
    if (permission.behavior === "deny") {
      recordPermission("deny");
      const result: ToolResult = {
        content: `Permission denied for ${block.name}: ${permission.reason}`,
        isError: true,
      };
      return {
        denied: true,
        execution: { toolUseId: block.id, toolName: block.name, toolInput, result },
      };
    }

    let surfacedRequest: PermissionRequest | undefined;
    if (permission.behavior === "ask") {
      surfacedRequest = {
        ...permission.request,
        reason: permission.reason,
        ...(autoReview && !preOutcome.permissionBehavior ? { autoReview } : {}),
      };
      if (preOutcome.permissionBehavior) delete surfacedRequest.sessionGrant;

      // Headless short-circuit: when shouldAvoidPermissionPrompts is on,
      // skip the user prompt and auto-deny. PreToolUse hooks have already
      // had their chance to allow the call above, so this goes straight
      // to deny — with a message that tells the model WHY and what to do
      // next.
      //
      // We deliberately do NOT call options.onPermissionRequest here.
      // It may still be plumbed through, but invoking it from a
      // backgrounded sub-agent would
      // pop a prompt in the parent's UI — see agentTool.ts for the long
      // list of failure modes that causes.
      let decision: PermissionDecision;
      if (options.shouldAvoidPermissionPrompts === true) {
        decision = "deny";
      } else {
        // Mark this specific card as blocked on the user's approval so the
        // UI can show "Waiting for permission…" on it (not just the prompt).
        setToolStatus(block.id, "waiting-permission");
        try {
          decision = options.onPermissionRequest
            ? await options.onPermissionRequest({ ...structuredClone(surfacedRequest), toolUseId: block.id })
            : "deny";
        } catch (error) {
          recordPermission("deny", "deny");
          throw error;
        }
      }
      // Callbacks can be supplied by untyped hosts. An absent or malformed
      // answer is never consent, nor is a plan-specific answer for a tool.
      const planApproval =
        block.name === "ExitPlanMode" && (decision === "allow_clear_context" || decision === "allow_accept_edits");
      if (decision !== "allow_once" && decision !== "allow_always" && !planApproval) decision = "deny";
      approvedPlanExit = block.name === "ExitPlanMode" && decision !== "deny" && context.abortSignal?.aborted === true;
      if (stopped() && decision !== "deny") decision = "deny";
      if (decision === "allow_always" && !surfacedRequest.sessionGrant) decision = "deny";
      recordPermission(
        decision === "deny" ? "deny" : "allow",
        options.shouldAvoidPermissionPrompts === true || !options.onPermissionRequest ? "auto_deny" : decision,
      );

      if (decision === "deny") {
        const denialMessage =
          options.shouldAvoidPermissionPrompts === true
            ? buildHeadlessDenialMessage(block.name)
            : `Permission denied for ${block.name}.`;
        const result: ToolResult = {
          content: denialMessage,
          isError: true,
        };
        return {
          denied: true,
          execution: { toolUseId: block.id, toolName: block.name, toolInput, result },
          permissionRequest: surfacedRequest,
        };
      }

      if (decision === "allow_always" && surfacedRequest.sessionGrant) {
        options.sessionPermissionRules?.grants?.remember(surfacedRequest.sessionGrant);
      }
    }

    const waitSignal = approvedPlanExit ? undefined : context.abortSignal;
    while (dispatch?.paused && !stopped()) await dispatch.wait(waitSignal);
    if (stopped()) return cancelled();

    // Stamp the tool_use id onto the per-call context so tools that
    // need to publish out-of-band updates (currently just AgentTool's
    // sub-agent progress store) can correlate their events back to
    // the right tool-call card in the UI.
    const callContext: ToolContext = {
      ...context,
      permissionSettings: settings ?? context.permissionSettings,
      sessionPermissionRules: options.sessionPermissionRules ?? context.sessionPermissionRules,
      confirmedPreview: Boolean(surfacedRequest && tool.permissionPreview),
      preventSandboxFallback: effectiveMode === "yolo",
      toolUseId: block.id,
      availableTools: options.availableTools ?? context.availableTools,
    };

    // ─── File-history track-edit (before the mutation) ────────────────
    // Back up the pre-edit content of any file Write/Edit is about to
    // change, so /rewind can restore it. Runs before tool.call so the
    // backup reflects the original content. Best-effort & non-blocking on
    // failure (handled inside fileHistoryTrackEdit).
    if (context.messageId && FILE_HISTORY_TOOLS.has(block.name)) {
      const fp = toolInput["file_path"];
      if (typeof fp === "string" && fp) {
        const absPath = path.isAbsolute(fp) ? fp : path.resolve(context.cwd, fp);
        await fileHistoryTrackEdit(absPath, context.messageId);
      }
    }

    do {
      while (dispatch?.paused && !stopped()) await dispatch.wait(waitSignal);
      if (stopped()) return cancelled();
      if (checkScope && !(await checkScope())) {
        decided.reason = scopeChanged;
        recordPermission("deny");
        return {
          denied: true,
          execution: {
            toolUseId: block.id,
            toolName: block.name,
            toolInput,
            result: { content: scopeChanged, isError: true },
          },
        };
      }
    } while (dispatch?.paused);
    if (stopped()) return cancelled();
    if (permission.behavior === "allow") recordPermission("allow");
    // Invoke before notifying listeners. Synchronous pause from an event
    // handler must never let another pending call cross this boundary.
    effectUncertain = !tool.isReadOnly();
    const invocation = tool.call(toolInput, callContext);
    setToolStatus(block.id, "running");
    dispatch?.step(block, "running");
    const rawResult = await invocation;
    let result: ToolResult = {
      ...rawResult,
      content: truncateToolResult(
        rawResult.content,
        toolConfigOf(activeHarness(), tool.name).maxResultChars ?? tool.maxResultSizeChars,
      ),
    };

    if (rawResult[SHELL_OUTCOME] && result.content !== rawResult.content) {
      result[SHELL_OUTCOME] = { ...rawResult[SHELL_OUTCOME], truncated: true };
    }

    // A failed call to a deferred tool whose schema was never loaded is
    // almost always a parameter guess. Tell the model to ToolSearch first
    // instead of letting it retry blind.
    if (result.isError) {
      const hint =
        options.toolSearchEnabled === false
          ? null
          : buildSchemaNotSentHint(tool, options.conversationMessages ?? [], options.availableTools ?? []);
      if (hint) {
        result = { ...result, content: appendTextToContent(result.content, hint) };
      }
    }

    // ─── PostToolUse hooks ───────────────────────────────────────────
    // Fire AFTER the tool executes. Two effects:
    //   - additionalContext  → appended to the tool_result the model sees
    //   - blockingError      → wraps the result with an error attachment
    //
    // We pass the raw (untruncated) response so hooks can introspect it;
    // the truncation applied above is purely for the model's prompt size.
    const postOutcome = await runPostToolUseHooks({
      toolName: block.name,
      toolInput,
      toolResponse: rawResult,
      toolUseId: block.id,
      cwd: context.cwd,
      signal: context.abortSignal,
    });
    if (postOutcome.additionalContext) {
      const sep = "\n\n[PostToolUse hook]\n";
      result = {
        ...result,
        content: appendTextToContent(result.content, sep + postOutcome.additionalContext),
      };
    }
    if (postOutcome.blockingError) {
      const blocked = `[PostToolUse hook blocked]\n${postOutcome.blockingError}`;
      if (result.isError) {
        result = { ...result, content: appendTextToContent(result.content, `\n\n${blocked}`) };
      } else if (effectUncertain && !result[SHELL_OUTCOME]?.readOnly) {
        // Suppressing a successful receipt cannot undo the action. Avoid a blind retry.
        result = { ...result, ...toolInvocationError(blocked, true) };
      } else {
        result = { ...result, content: blocked, isError: true };
      }
    }

    if (!result.isError) {
      const filePaths = extractToolFilePaths(block.name, toolInput);
      if (filePaths.length > 0) {
        activateConditionalSkillsForPaths(filePaths, context.cwd, { toolUseId: block.id });
      }
    }

    if (preOutcome.additionalContext) {
      const sep = "\n\n[PreToolUse hook]\n";
      result = {
        ...result,
        content: prependTextToContent(result.content, preOutcome.additionalContext + sep),
      };
    }

    return {
      execution: { toolUseId: block.id, toolName: block.name, toolInput, result },
      ...(surfacedRequest ? { permissionRequest: surfacedRequest } : {}),
    };
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? (error.stack ?? error.message) : String(error);
    const result = toolInvocationError(errorMessage, effectUncertain);
    return {
      execution: { toolUseId: block.id, toolName: block.name, toolInput, result },
    };
  }
}

/**
 * A free slot may take another block only from this concurrency-safe batch.
 * Index the results by request order, even when later calls finish first.
 */
async function runBlocksConcurrently(
  blocks: ToolUseBlock[],
  context: ToolContext,
  options: RunToolsOptions,
): Promise<RunOneToolReturn[]> {
  if (blocks.length <= MAX_TOOL_USE_CONCURRENCY) {
    return Promise.all(blocks.map((b) => runOneToolBlock(b, context, options)));
  }
  const out = new Array<RunOneToolReturn>(blocks.length);
  let next = 0;
  async function worker(): Promise<void> {
    try {
      while (next < blocks.length) {
        const index = next++;
        out[index] = await runOneToolBlock(blocks[index], context, options);
      }
    } catch (error) {
      // Tool errors normally return a result. If dispatch itself rejects,
      // don't let the other workers start queued calls after this batch fails.
      next = blocks.length;
      throw error;
    }
  }
  await Promise.all(Array.from({ length: MAX_TOOL_USE_CONCURRENCY }, worker));
  return out;
}

export async function runTools(
  contentBlocks: ContentBlock[],
  context: ToolContext,
  options: RunToolsOptions = {},
): Promise<{
  toolResultsMessage: MessageParam;
  executions: ToolExecutionResult[];
  permissionRequests: PermissionRequest[];
}> {
  const toolUseBlocks = contentBlocks.filter((block): block is ToolUseBlock => block.type === "tool_use");

  currentDispatch()?.queue(toolUseBlocks);
  const executions: ToolExecutionResult[] = [];
  const permissionRequests: PermissionRequest[] = [];

  for (const batch of partitionToolCalls(toolUseBlocks, options.availableTools)) {
    const results =
      batch.isConcurrencySafe && batch.blocks.length > 1
        ? await runBlocksConcurrently(batch.blocks, context, options)
        : await runBlocksSerially(batch.blocks, context, options);
    for (const r of results) {
      executions.push(r.execution);
      if (r.permissionRequest) permissionRequests.push(r.permissionRequest);
    }
  }

  options.failures?.observe(executions, harnessSetting<number>("features.repeatedFailureLimit"));

  // Build the final tool_results message in the same order as the
  // original tool_use blocks — the API requires this strict pairing.
  const toolResults = executions.map((e) => ({
    type: "tool_result" as const,
    tool_use_id: e.toolUseId,
    content: e.result.content,
    ...(e.result.isError ? { is_error: true } : {}),
  }));

  return {
    toolResultsMessage: markMessageSource({ role: "user", content: toolResults as any }, "tool_result"),
    executions,
    permissionRequests,
  };
}

/**
 * Run blocks one-after-the-other. Used for unsafe batches (Write/Edit/
 * Bash/etc.) where interleaving could corrupt shared state, or for
 * any singleton batch that didn't qualify for parallel execution.
 */
async function runBlocksSerially(
  blocks: ToolUseBlock[],
  context: ToolContext,
  options: RunToolsOptions,
): Promise<RunOneToolReturn[]> {
  const out: RunOneToolReturn[] = [];
  for (const b of blocks) {
    out.push(await runOneToolBlock(b, context, options));
  }
  return out;
}

export async function* query(params: QueryParams): AsyncGenerator<AgenticLoopEvent, AgenticLoopResult> {
  const maxTurns = params.maxTurns ?? MAX_TOOL_TURNS;
  const failures = new RepeatedFailures();
  let state: LoopState = {
    messages: [...params.messages],
    turnCount: 0,
    aborted: false,
  };
  const totalUsage: Usage = {
    input_tokens: 0,
    output_tokens: 0,
  };
  let lastCallUsage: Usage = {
    input_tokens: 0,
    output_tokens: 0,
  };

  // Stop-hook re-entry guard — see the call site below for context.
  let stopHookFired = false;

  // ─── Recovery state ──────────────────────────────────────────────
  // `maxOutputTokensOverride`: while set, the next API call uses this higher
  //   max_tokens (the silent 64K escalation). Reset to undefined after a
  //   normal turn or once multi-turn recovery takes over.
  // `maxOutputTokensRecoveryCount`: how many continuation prompts we've
  //   injected after hitting the cap. A successful edit can renew this budget once.
  // `hasAttemptedReactiveCompact`: one-shot guard so a prompt-too-long error
  //   triggers compaction at most once — without it, "compact → still too
  //   long → compact" would loop forever burning API calls.
  let maxOutputTokensOverride: number | undefined;
  let maxOutputTokensRecoveryCount = 0;
  let consecutiveEmptyCutoffs = 0;
  let pendingReview: string | undefined;
  let renewedAfterEdit = false;
  const progress = new ProgressReminder();
  let hasAttemptedReactiveCompact = false;
  // A compaction within this turn that failed is not tried again on every
  // round; the blocking check below then ends the turn as before.
  let midTurnCompactFailed = false;
  // The request whose output the loop is acting on; requests the loop's tools
  // and compaction make name it as their parent.
  let lastRequestId: string | undefined;
  // Decisions made while a sub-agent works name it.
  const frameAgent = params.subagentInfo
    ? { agent: { id: params.subagentInfo.agentId, type: params.subagentInfo.agentType } }
    : {};
  const turnId = params.toolContext.messageId;
  const planReminder = new PlanReminderTracker({
    cwd: params.toolContext.cwd,
    sessionId: params.toolContext.sessionId ?? "default",
  });
  const cleared = params.clearedContent ?? new ClearedContent();
  // The open plan items, for the state a summary brings back.
  const restorePermissions = () => ({
    sessionId: params.toolContext.sessionId,
    mode: (params.toolContext.getPermissionMode?.() as PermissionMode | undefined) ?? params.permissionMode,
    settings: params.permissionSettings,
    sessionRules: params.sessionPermissionRules,
  });
  const planItemsNow = () =>
    openPlanText(
      params.toolContext.sessionId ?? "default",
      ((params.getTools ? params.getTools() : params.tools) ?? []).filter(hasValidToolInputSchema),
    );

  const dispatch = currentDispatch();
  const cancelled = () => dispatch?.cancelled || params.abortSignal?.aborted;
  while (state.turnCount < maxTurns) {
    while (dispatch?.paused && !cancelled()) await dispatch.wait(params.abortSignal);
    if (cancelled()) {
      const abortedState = { ...state, aborted: true };
      yield { type: "turn_complete", reason: "aborted", turnCount: state.turnCount };
      return { state: abortedState, usage: totalUsage, lastCallUsage, reason: "aborted" };
    }

    if (state.turnCount > 0 && params.beforeModelCall) {
      const incoming = await params.beforeModelCall();
      if (incoming.length > 0) {
        failures.reset();
        progress.reset();
        pendingReview = undefined;
        consecutiveEmptyCutoffs = 0;
        if (dispatch) dispatch.modelSetupAttempted = false;
        state = { ...state, messages: [...state.messages, ...incoming] };
        for (const message of incoming) yield { type: "tool_result_message", message };
      }
    }

    // Pick up edited settings files; everything this request reads comes
    // from one snapshot of the Agent's settings.
    await refreshHarness();

    const nextTurnCount = state.turnCount + 1;

    // Token budget check before API call (skip first turn — let the API decide)
    if (state.turnCount > 0) {
      // The last request's usage covers the conversation up to its response,
      // the latest assistant message; tool results after it are estimated.
      const usageAnchor = () => {
        if (getTokenCountFromUsage(lastCallUsage) === 0) return undefined;
        for (let index = state.messages.length - 1; index >= 0; index--) {
          if (state.messages[index]!.role === "assistant") return index;
        }
        return undefined;
      };
      const estimate = () => {
        const anchor = usageAnchor();
        return estimateSentTokens(state.messages, cleared, {
          ...(anchor !== undefined ? { usage: lastCallUsage, usageAnchorIndex: anchor } : {}),
          systemPrompt: params.systemPrompt,
        });
      };
      let estimatedTokens = estimate();

      // A turn that grows past the auto-compaction threshold compacts here,
      // as a new prompt would, instead of running into the blocking limit.
      // Old tool results are cleared earlier, at the micro-compaction threshold.
      const clearingDue =
        harnessSetting<boolean>("compaction.microcompact") && estimatedTokens >= getMicroCompactThreshold(params.model);
      const summaryDue = isAutoCompactEnabled() && estimatedTokens >= getAutoCompactThreshold(params.model);
      if (!midTurnCompactFailed && (clearingDue || summaryDue)) {
        try {
          const compactResult = await runInRequestFrame({ requestId: lastRequestId, turnId, ...frameAgent }, () =>
            compactMessages(state.messages, undefined, {
              ...(usageAnchor() !== undefined ? { usage: lastCallUsage, usageAnchorIndex: usageAnchor() } : {}),
              systemPrompt: params.systemPrompt,
              model: params.model,
              cwd: params.toolContext.cwd,
              ...(params.abortSignal ? { signal: params.abortSignal } : {}),
              trigger: "auto",
              planItems: planItemsNow,
              permissions: restorePermissions(),
              cleared,
            }),
          );
          if (compactResult.didCompact || compactResult.didMicroCompact) {
            state = { ...state, messages: [...compactResult.messages] };
            // After a summary the last request's usage described messages
            // that are gone. Clearing keeps the messages, and the estimate
            // takes off what it saved.
            if (compactResult.didCompact) lastCallUsage = { input_tokens: 0, output_tokens: 0 };
            yield {
              type: "context_compacted",
              messages: [...state.messages],
              didCompact: compactResult.didCompact,
              ...(compactResult.summary !== undefined ? { summary: compactResult.summary } : {}),
              ...(compactResult.strategy ? { strategy: compactResult.strategy } : {}),
            };
            estimatedTokens = estimate();
          }
        } catch {
          if (params.abortSignal?.aborted) continue;
          midTurnCompactFailed = true;
        }
      }

      const warningState = calculateTokenWarningState(estimatedTokens, params.model);

      if (warningState.state !== "normal") {
        yield { type: "token_warning", warning: warningState };
      }

      if (warningState.state === "blocking") {
        yield {
          type: "error",
          error: new Error(
            `Context window limit reached (${estimatedTokens} tokens estimated, blocking limit ${warningState.blockingLimit}, window ${warningState.contextWindow}). ` +
              `Use /compact to free space.`,
          ),
        };
        yield { type: "turn_complete", reason: "blocking_limit", turnCount: nextTurnCount };
        return {
          state: { ...state, turnCount: nextTurnCount },
          usage: totalUsage,
          lastCallUsage,
          reason: "blocking_limit",
        };
      }
    }

    // ─── ToolSearch: shape this request's tools + messages ────────────
    // Deferred tools (MCP / shouldDefer) are sent only if a tool_reference
    // in the history has loaded them; the rest are announced by name in an
    // <available-deferred-tools> block prepended to the API copy of the
    // history. `state.messages` itself is never mutated by this step.
    const requestHarness = await harnessFor(params.toolContext.cwd);
    const featureSettings = featureSettingsOf(requestHarness);
    // Explicit per-invocation model selection remains authoritative for child
    // agents. Main requests can route thinking or oversized context by role.
    const { buildDefaultThinkingConfig } = await import("../utils/thinking.js");
    const thinking = buildDefaultThinkingConfig();
    const { getContextWindowForModel } = await import("../utils/tokens.js");
    const baseProfile = await resolveProfile(params.model, params.toolContext.cwd);
    const sentMessages = modelView(state.messages, cleared);
    const contextTokens = tokenCountWithEstimation(sentMessages, { systemPrompt: params.systemPrompt });
    const roleModel =
      !params.subagentInfo && !params.explicitModel && typeof getFlagSettings()?.model !== "string"
        ? ((contextTokens > getContextWindowForModel(baseProfile.id) * 0.8
            ? featureSettings.modelRoles.longContext
            : undefined) ?? (thinking.type !== "disabled" ? featureSettings.modelRoles.think : undefined))
        : undefined;
    const requestModel = roleModel ?? params.model;
    const profile = roleModel ? await resolveProfile(requestModel, params.toolContext.cwd) : baseProfile;
    const currentTools = effectiveModelMetadata(profile).tools
      ? ((params.getTools ? params.getTools() : params.tools) ?? []).filter(hasValidToolInputSchema)
      : [];
    const recoverProgress = harnessSetting<boolean>("features.progressRecovery");
    const canRemind = () => recoverProgress && !planReminder.planUpdated && restorePermissions().mode !== "plan";
    const canSuggestEdit = () =>
      canRemind() &&
      !params.subagentInfo?.readOnlyShell &&
      currentTools.some((tool) => FILE_HISTORY_TOOLS.has(tool.name) && tool.capabilities?.writes === "workspace");
    const prepared = prepareToolSearchRequest({
      tools: currentTools,
      messages: sentMessages,
      model: profile.model,
      env: {
        profileId: profile.id,
        protocol: profile.protocol,
        baseURL: getProfileBaseURL(profile),
        settings: featureSettings,
      },
      hasPendingMcpServers: hasPendingMcpServers(),
      source: params.subagentInfo ? "subagent" : "query",
    });
    while (dispatch?.paused && !cancelled()) await dispatch.wait(params.abortSignal);
    if (cancelled()) continue;
    // Empty cutoffs have no draft or call to pair with a continuation.
    // Apply one hint to this request only, using the current permissions.
    // A new request or resumed session must not inherit stale advice.
    const timeHint = params.subagentInfo ? undefined : dispatch?.deadline?.takeReminder();
    const requestMessages =
      consecutiveEmptyCutoffs || pendingReview || timeHint ? [...prepared.messages] : prepared.messages;
    if (consecutiveEmptyCutoffs) {
      const content = !recoverProgress
        ? emptyOutputRecovery(maxOutputTokensRecoveryCount - 1)
        : progress.verifying &&
            canRemind() &&
            (consecutiveEmptyCutoffs === 1 || !progress.observation.uncertainEffects) &&
            maxOutputTokensRecoveryCount < MAX_OUTPUT_TOKENS_RECOVERY_LIMIT
          ? progress.verificationRecovery(maxOutputTokensRecoveryCount - 1)
          : stepwiseRecovery(maxOutputTokensRecoveryCount, consecutiveEmptyCutoffs, progress, canSuggestEdit());
      const brief =
        recoverProgress && !progress.verifying && maxOutputTokensRecoveryCount < MAX_OUTPUT_TOKENS_RECOVERY_LIMIT
          ? recoveryBudget(
              requestTokenLimit(profile, maxOutputTokensOverride ?? DEFAULT_MAX_TOKENS, false),
              canSuggestEdit() && progress.canFocus,
            )
          : "";
      requestMessages.push(markMessageSource({ role: "user", content: brief + content }, "meta"));
    }
    if (pendingReview && !consecutiveEmptyCutoffs && canRemind()) {
      requestMessages.push(markMessageSource({ role: "user", content: pendingReview }, "meta"));
    }
    pendingReview = undefined;
    if (timeHint)
      requestMessages.push(
        markMessageSource({ role: "user", content: `${PLAN_REMINDER_PREFIX}\n${timeHint}` }, "meta"),
      );
    lastRequestId = randomUUID();
    const stream = streamMessage({
      messages: requestMessages,
      model: requestModel,
      profile,
      system: params.systemPrompt,
      tools: prepared.tools.length > 0 ? prepared.tools : undefined,
      toolSearchEnabled: prepared.enabled,
      betaHeaders: prepared.betaHeaders,
      signal: params.abortSignal,
      // Silent 64K escalation override (undefined → default cap).
      ...(maxOutputTokensOverride !== undefined ? { maxTokens: maxOutputTokensOverride } : {}),
      querySource: params.querySource,
      ...(params.toolContext.sessionId ? { promptCacheKey: params.toolContext.sessionId } : {}),
      trace: {
        purpose: params.subagentInfo ? "subagent" : "main",
        requestId: lastRequestId,
        ...(params.subagentInfo
          ? { agent: { id: params.subagentInfo.agentId, type: params.subagentInfo.agentType } }
          : { conversation: state.messages }),
        ...(turnId ? { turnId } : {}),
      },
    });

    let assistantContent: ContentBlock[] = [];
    let stopReason = "";
    // Capture a surfaced stream error so the outer scope can decide
    // on a recovery path (reactive compact) instead of failing inline.
    let streamError: { error: Error; category?: string } | undefined;
    let startedTool = false;

    dispatch?.model(1);
    try {
      while (dispatch?.paused && !cancelled()) await dispatch.wait(params.abortSignal);
      if (cancelled()) continue;
      while (true) {
        const { value, done } = await stream.next();
        if (done) {
          const streamResult = value;
          if (!streamResult) {
            yield { type: "turn_complete", reason: "model_error", turnCount: nextTurnCount };
            return {
              state: { ...state, turnCount: nextTurnCount },
              usage: totalUsage,
              lastCallUsage,
              reason: "model_error",
            };
          }

          lastCallUsage = { ...streamResult.usage };
          // This usage counts the conversation as cleared when it was sent.
          cleared.markSent();
          totalUsage.input_tokens += streamResult.usage.input_tokens;
          totalUsage.output_tokens += streamResult.usage.output_tokens;
          totalUsage.cache_creation_input_tokens =
            (totalUsage.cache_creation_input_tokens ?? 0) + (streamResult.usage.cache_creation_input_tokens ?? 0);
          totalUsage.cache_read_input_tokens =
            (totalUsage.cache_read_input_tokens ?? 0) + (streamResult.usage.cache_read_input_tokens ?? 0);
          assistantContent = streamResult.assistantMessage.content as ContentBlock[];
          stopReason = streamResult.stopReason;
          break;
        }

        switch (value.type) {
          case "text":
            yield value;
            break;
          case "thinking_start":
          case "thinking_delta":
          case "thinking_done":
          case "redacted_thinking":
            yield value;
            break;
          case "tool_use_start":
          case "tool_use_input":
            startedTool = true;
            yield value;
            break;
          case "retry":
            if (value.discardPartial) yield { type: "stream_restart", reason: "stream_retry" };
            yield {
              type: "api_retry",
              attempt: value.attempt,
              maxRetries: value.maxRetries,
              delayMs: value.delayMs,
              message: value.errorMessage,
            };
            break;
          case "error":
            // Capture and break; the post-stream block decides whether to
            // recover (reactive compact) or surface the error.
            streamError = { error: value.error, category: value.category };
            break;
        }
        if (streamError) break;
      }
    } finally {
      dispatch?.model(-1);
    }

    // Tool receipts must map to exactly one call within this response.
    // Reject ambiguous batches before committing history or dispatching
    // any sibling. A later response may legitimately reuse an earlier id.
    if (!streamError && stopReason !== "max_tokens") {
      const ids = new Set<string>();
      for (const block of assistantContent) {
        if (block.type !== "tool_use") continue;
        if (!block.id || ids.has(block.id)) {
          streamError = { error: new Error("Missing or duplicate tool call ID. No tools ran for this response.") };
          break;
        }
        ids.add(block.id);
      }
    }

    // ─── Stream error handling (reactive compact) ────────────────────
    // An interrupt aborts the request; the provider reports that as an error,
    // but the turn ended because the user stopped it.
    if (cancelled()) {
      yield { type: "turn_complete", reason: "aborted", turnCount: nextTurnCount };
      return {
        state: { ...state, turnCount: nextTurnCount, aborted: true },
        usage: totalUsage,
        lastCallUsage,
        reason: "aborted",
      };
    }
    if (streamError) {
      while (dispatch?.paused && !cancelled()) await dispatch.wait(params.abortSignal);
      if (cancelled()) continue;
      // Prompt-too-long → summarize the history once and retry the turn,
      // unless the Agent turned automatic compaction off. Guarded by
      // hasAttemptedReactiveCompact so we never loop on it.
      if (
        streamError.category === "prompt_too_long" &&
        !startedTool &&
        !hasAttemptedReactiveCompact &&
        state.messages.length > 0 &&
        isAutoCompactEnabled()
      ) {
        hasAttemptedReactiveCompact = true;
        try {
          const compactResult = await runInRequestFrame({ requestId: lastRequestId, turnId, ...frameAgent }, () =>
            compactMessages(state.messages, undefined, {
              systemPrompt: params.systemPrompt,
              model: params.model,
              cwd: params.toolContext.cwd,
              ...(params.abortSignal ? { signal: params.abortSignal } : {}),
              trigger: "reactive",
              force: true,
              planItems: planItemsNow,
              permissions: restorePermissions(),
              cleared,
            }),
          );
          if (compactResult.didCompact) {
            state = {
              messages: [...compactResult.messages],
              turnCount: state.turnCount,
              aborted: false,
            };
            // Clear any partially-streamed text and reset token override.
            maxOutputTokensOverride = undefined;
            lastCallUsage = { input_tokens: 0, output_tokens: 0 };
            yield { type: "stream_restart", reason: "reactive_compact" };
            yield {
              type: "context_compacted",
              messages: [...state.messages],
              didCompact: true,
              ...(compactResult.summary !== undefined ? { summary: compactResult.summary } : {}),
              ...(compactResult.strategy ? { strategy: compactResult.strategy } : {}),
            };
            continue;
          }
        } catch {
          // Compaction itself failed — fall through and surface the original.
        }
        // Interrupted while summarizing: the turn ends as stopped, not as a model error.
        if (params.abortSignal?.aborted) {
          yield { type: "turn_complete", reason: "aborted", turnCount: nextTurnCount };
          return {
            state: { ...state, turnCount: nextTurnCount, aborted: true },
            usage: totalUsage,
            lastCallUsage,
            reason: "aborted",
          };
        }
      }

      yield { type: "error", error: streamError.error };
      yield { type: "turn_complete", reason: "model_error", turnCount: nextTurnCount };
      return {
        state: { ...state, turnCount: nextTurnCount },
        usage: totalUsage,
        lastCallUsage,
        reason: "model_error",
      };
    }

    const truncated = stopReason === "max_tokens";
    if (truncated && maxOutputTokensOverride === undefined) {
      // The profile may pin maxTokens or cap both requests at the same
      // model limit. Retrying an identical request wastes an entire response.
      const normal = requestTokenLimit(profile, DEFAULT_MAX_TOKENS, false);
      const higher = requestTokenLimit(profile, ESCALATED_MAX_TOKENS, false);
      if (higher > normal) {
        maxOutputTokensOverride = higher;
        yield { type: "stream_restart", reason: "max_tokens_escalation" };
        continue;
      }
    }
    maxOutputTokensOverride = undefined;

    // The last block might be partial even if the accumulated JSON parses.
    // Preserve earlier complete calls with an explicit cancellation, never
    // execute them or leave an unmatched tool_use on the next request.
    const paired = new Set<string>();
    const pairCalls = truncated && harnessSetting<boolean>("features.pairTruncatedCalls");
    const committed = truncated
      ? assistantContent.filter((block, index) => {
          if (block.type === "text") return block.text.trim() !== "";
          if (!pairCalls || block.type !== "tool_use" || index === assistantContent.length - 1) return false;
          if (
            !block.id ||
            !block.name ||
            paired.has(block.id) ||
            !block.input ||
            typeof block.input !== "object" ||
            Array.isArray(block.input) ||
            Object.hasOwn(block.input, "_raw")
          )
            return false;
          paired.add(block.id);
          return true;
        })
      : assistantContent;
    state = { ...state, turnCount: nextTurnCount, aborted: false };
    if (!truncated || committed.length) {
      const assistantMessage: MessageParam = { role: "assistant", content: committed as any };
      state = { ...state, messages: [...state.messages, assistantMessage] };
      yield { type: "assistant_message", message: assistantMessage };
    }
    // Per-turn usage event — let downstream consumers (notably
    // runChildAgent → subAgentProgressStore) update live counters
    // without having to wait for the loop's final return value.
    yield {
      type: "turn_usage",
      turnUsage: { ...lastCallUsage },
      cumulativeUsage: { ...totalUsage },
      turnCount: state.turnCount,
    };

    if (truncated) {
      if (paired.size) {
        const content = "Output was truncated. This call did not run.";
        const results = markMessageSource(
          {
            role: "user",
            content: [...paired].map((tool_use_id) => ({
              type: "tool_result" as const,
              tool_use_id,
              content,
              is_error: true,
            })),
          },
          "tool_result",
        );
        state = { ...state, messages: [...state.messages, results] };
        for (const block of committed) {
          if (block.type === "tool_use")
            yield {
              type: "tool_use_done",
              id: block.id,
              name: block.name,
              input: block.input,
              result: { content, isError: true },
            };
        }
        yield { type: "tool_result_message", message: results };
      }
      if (maxOutputTokensRecoveryCount >= MAX_OUTPUT_TOKENS_RECOVERY_LIMIT) {
        const error = new Error(
          "Model output token limit reached after repeated continuations. Resume with a smaller step or increase the model's output limit.",
        );
        yield { type: "error", error };
        yield { type: "turn_complete", reason: "model_error", turnCount: state.turnCount };
        return { state, usage: totalUsage, lastCallUsage, reason: "model_error" };
      }
      const retryTool = startedTool || assistantContent.some((block) => block.type === "tool_use");
      if (recoverProgress && !retryTool && !committed.length) {
        consecutiveEmptyCutoffs++;
        maxOutputTokensRecoveryCount++;
        continue;
      }
      consecutiveEmptyCutoffs = 0;
      const recoveryMessage: MessageParam = markMessageSource(
        {
          role: "user",
          content: retryTool
            ? "Output token limit hit. No tool ran in that response. Take one small concrete step now. Split large tool inputs into smaller calls."
            : committed.length
              ? MAX_OUTPUT_TOKENS_RECOVERY_PROMPT
              : emptyOutputRecovery(maxOutputTokensRecoveryCount),
        },
        "meta",
      );
      state = { ...state, messages: [...state.messages, recoveryMessage] };
      yield { type: "tool_result_message", message: recoveryMessage };
      maxOutputTokensRecoveryCount++;
      continue;
    }

    const resumedEmpty = consecutiveEmptyCutoffs > 0;
    consecutiveEmptyCutoffs = 0;
    if (stopReason !== "tool_use") {
      while (dispatch?.paused && !cancelled()) await dispatch.wait(params.abortSignal);
      if (cancelled()) continue;
      if (params.beforeModelCall && state.turnCount < maxTurns) {
        const incoming = await params.beforeModelCall();
        if (incoming.length > 0) {
          failures.reset();
          progress.reset();
          if (dispatch) dispatch.modelSetupAttempted = false;
          state = { ...state, messages: [...state.messages, ...incoming] };
          for (const message of incoming) yield { type: "tool_result_message", message };
          continue;
        }
      }
      // ─── Stop hook ────────────────────────────────────────────────
      // Fire user-defined Stop hooks before the loop returns. A hook
      // can inject extra context that becomes a user message and
      // continues the loop ("not done yet — keep going"), or it can
      // just observe the final assistant message and emit telemetry.
      //
      // `stopHookFired` acts as a `stop_hook_active` flag — once a Stop
      // hook has caused us to re-enter the loop, the hook is not run again
      // on the second pass so misbehaving hooks can't trigger an infinite
      // re-prompt cycle.
      if (!stopHookFired) {
        const lastAssistantText = extractLastAssistantText(assistantContent);
        const stopOutcome = params.subagentInfo
          ? await runSubagentStopHooks({
              agentId: params.subagentInfo.agentId,
              agentType: params.subagentInfo.agentType,
              lastAssistantMessage: lastAssistantText,
              cwd: params.toolContext.cwd,
              signal: params.abortSignal,
            })
          : await runStopHooks({
              lastAssistantMessage: lastAssistantText,
              cwd: params.toolContext.cwd,
              signal: params.abortSignal,
            });

        const continuationText = stopOutcome.blockingError || stopOutcome.additionalContext;
        if (continuationText) {
          stopHookFired = true;
          const continuationMessage: MessageParam = markMessageSource(
            { role: "user", content: `[stop-hook]\n${continuationText}` },
            "hook_output",
          );
          state = {
            messages: [...state.messages, continuationMessage],
            turnCount: state.turnCount,
            aborted: false,
          };
          yield { type: "tool_result_message", message: continuationMessage };
          continue;
        }
      }

      yield { type: "turn_complete", reason: "completed", turnCount: state.turnCount };
      return { state, usage: totalUsage, lastCallUsage, reason: "completed" };
    }

    const { toolResultsMessage, executions, permissionRequests } = await runInRequestFrame(
      { requestId: lastRequestId, turnId, ...frameAgent },
      () =>
        runTools(
          assistantContent,
          {
            ...params.toolContext,
            abortSignal: params.abortSignal,
          },
          {
            permissionMode: params.permissionMode,
            permissionSettings: params.permissionSettings,
            sessionPermissionRules: params.sessionPermissionRules,
            onPermissionRequest: params.onPermissionRequest,
            shouldAvoidPermissionPrompts: params.shouldAvoidPermissionPrompts,
            conversationMessages: state.messages,
            model: params.model,
            availableTools: currentTools,
            readOnlyShell: params.subagentInfo?.readOnlyShell,
            failures,
            toolSearchEnabled: prepared.enabled,
            ...(params.subagentInfo
              ? { agent: { id: params.subagentInfo.agentId, type: params.subagentInfo.agentType } }
              : {}),
          },
        ),
    );

    for (const request of permissionRequests) {
      yield { type: "permission_request", request };
    }

    for (const execution of executions) {
      yield {
        type: "tool_use_done",
        id: execution.toolUseId,
        name: execution.toolName,
        input: execution.toolInput,
        result: execution.result,
      };
    }

    state = {
      messages: [...state.messages, toolResultsMessage],
      turnCount: state.turnCount,
      aborted: false,
    };
    yield { type: "tool_result_message", message: toolResultsMessage };

    if (failures.stopMessage && !cancelled()) {
      yield { type: "error", error: new Error(failures.stopMessage) };
      yield {
        type: "turn_complete",
        reason: "model_error",
        turnCount: state.turnCount,
        stopMessage: failures.stopMessage,
      };
      return { state, usage: totalUsage, lastCallUsage, reason: "model_error" };
    }

    // A rejected write, a search or a shell command never resets the counter.
    // Even with successful edits, renew at most once per user request.
    const edited = progress.observe(executions, params.toolContext.cwd);
    pendingReview = edited && recoverProgress ? progress.reviewAfterEdit(resumedEmpty, executions) : undefined;
    if (recoverProgress && edited && !renewedAfterEdit && maxOutputTokensRecoveryCount) {
      maxOutputTokensRecoveryCount = 0;
      renewedAfterEdit = true;
    }
    let reminder = await planReminder.afterRound(
      executions.map((execution) => execution.toolName),
      currentTools,
    );
    if (!reminder && canRemind() && harnessSetting<boolean>("features.planReminder")) {
      const verificationRounds = harnessValue<number>(requestHarness, "features.verificationReminderRounds");
      const hint = failures.diagnosticHint ?? progress.next(progress.canFocus && canSuggestEdit(), verificationRounds);
      if (hint && !(await planItemsNow().catch(() => undefined)))
        reminder = markMessageSource({ role: "user", content: `${PLAN_REMINDER_PREFIX}\n${hint}` }, "meta");
    }
    if (reminder) {
      state = { ...state, messages: [...state.messages, reminder] };
      yield { type: "tool_result_message", message: reminder };
    }
  }

  const stopMessage = params.subagentInfo
    ? `Stopped after ${state.turnCount} tool turns. Delegate a smaller step or raise features.subagentMaxTurns or this agent's own maxTurns limit.`
    : `Stopped after ${state.turnCount} tool turns. Send another message to continue this session, or raise features.maxTurns.`;
  yield { type: "turn_complete", reason: "max_turns", turnCount: state.turnCount, stopMessage };
  return {
    state,
    usage: totalUsage,
    lastCallUsage,
    reason: "max_turns",
  };
}
