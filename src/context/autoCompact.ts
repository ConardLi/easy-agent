import type { MessageParam } from "@anthropic-ai/sdk/resources/messages.js";
import { type ClearedContent, compactMessages, type CompactionResult, modelView } from "./compaction.js";
import {
  tokenCountWithEstimation,
  getAutoCompactThreshold,
  getBlockingLimit,
  getContextWindowForModel,
  getEffectiveContextWindowSize,
  WARNING_THRESHOLD_BUFFER_TOKENS,
} from "../utils/tokens.js";
import { debugLog } from "../utils/log.js";
import type { Usage } from "../types/message.js";
import { defineSessionState } from "../state/sessionScope.js";
import { harnessSetting } from "../harness/active.js";

export { getAutoCompactThreshold, getBlockingLimit };

export const MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES = 3;

/** Whether the Agent summarizes the conversation without being asked (`compaction.auto`). */
export function isAutoCompactEnabled(): boolean {
  return harnessSetting<boolean>("compaction.auto");
}

export type TokenWarningState = "normal" | "warning" | "error" | "blocking";

export interface TokenWarningResult {
  state: TokenWarningState;
  estimatedTokens: number;
  threshold: number;
  blockingLimit: number;
  contextWindow: number;
}

/** Circuit-breaker counter; one per session scope. */
const autoCompactFailures = defineSessionState("autoCompactFailures", () => ({ consecutive: 0 }));

export function resetAutoCompactFailures(): void {
  autoCompactFailures().consecutive = 0;
}

function scaleBuffer(buffer: number, effectiveWindow: number): number {
  // For large windows (>=200K), use the original fixed buffer.
  // For smaller windows, scale proportionally so ratios stay sensible.
  const referenceWindow = 180_000; // effectiveContextWindow at 200K
  if (effectiveWindow >= referenceWindow) return buffer;
  return Math.round(buffer * (effectiveWindow / referenceWindow));
}

export function calculateTokenWarningState(estimatedTokens: number, model: string): TokenWarningResult {
  const contextWindow = getContextWindowForModel(model);
  const effective = getEffectiveContextWindowSize(model);
  const blockingLimit = getBlockingLimit(model);
  const autoCompactThreshold = getAutoCompactThreshold(model);
  const warningThreshold = Math.max(0, effective - scaleBuffer(WARNING_THRESHOLD_BUFFER_TOKENS, effective));

  let state: TokenWarningState = "normal";
  if (estimatedTokens >= blockingLimit) {
    state = "blocking";
  } else if (estimatedTokens >= autoCompactThreshold) {
    state = "error";
  } else if (estimatedTokens >= warningThreshold) {
    state = "warning";
  }

  return {
    state,
    estimatedTokens,
    threshold: autoCompactThreshold,
    blockingLimit,
    contextWindow,
  };
}

export function isAtBlockingLimit(estimatedTokens: number, model: string): boolean {
  return estimatedTokens >= getBlockingLimit(model);
}

export function shouldAutoCompact(estimatedTokens: number, model: string, querySource?: string): boolean {
  if (querySource === "compact" || querySource === "session_memory" || !isAutoCompactEnabled()) {
    return false;
  }
  if (autoCompactFailures().consecutive >= MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES) {
    debugLog("autoCompact", "circuit_breaker", {
      consecutiveFailures: autoCompactFailures().consecutive,
    });
    return false;
  }
  return estimatedTokens >= getAutoCompactThreshold(model);
}

export async function autoCompactIfNeeded(
  messages: MessageParam[],
  model: string,
  options: {
    usage?: Usage;
    usageAnchorIndex?: number;
    systemPrompt?: string;
    querySource?: string;
    cwd?: string;
    signal?: AbortSignal;
    /** The conversation's record of cleared content; the estimate counts what the model is sent. */
    cleared?: ClearedContent;
    planItems?: () => Promise<string | undefined>;
  },
): Promise<{ result: CompactionResult; didAutoCompact: boolean }> {
  const estimatedTokens = tokenCountWithEstimation(modelView(messages, options.cleared), options);

  if (!shouldAutoCompact(estimatedTokens, model, options.querySource)) {
    return {
      result: { messages, didCompact: false, didMicroCompact: false },
      didAutoCompact: false,
    };
  }

  debugLog("autoCompact", "triggering", {
    estimatedTokens,
    threshold: getAutoCompactThreshold(model),
    consecutiveFailures: autoCompactFailures().consecutive,
  });

  try {
    const result = await compactMessages(messages, undefined, {
      usage: options.usage,
      usageAnchorIndex: options.usageAnchorIndex,
      systemPrompt: options.systemPrompt,
      model,
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.cleared ? { cleared: options.cleared } : {}),
      ...(options.planItems ? { planItems: options.planItems } : {}),
      force: true,
    });
    autoCompactFailures().consecutive = 0;
    return { result, didAutoCompact: result.didCompact };
  } catch (error) {
    // An interrupt is not a failure of compaction.
    if (options.signal?.aborted) {
      return { result: { messages, didCompact: false, didMicroCompact: false }, didAutoCompact: false };
    }
    autoCompactFailures().consecutive++;
    debugLog("autoCompact", "failure", {
      error: error instanceof Error ? error.message : String(error),
      consecutiveFailures: autoCompactFailures().consecutive,
    });
    return {
      result: { messages, didCompact: false, didMicroCompact: false },
      didAutoCompact: false,
    };
  }
}
