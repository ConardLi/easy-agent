/**
 * Streaming — AsyncGenerator wrapper over the Anthropic streaming API.
 *
 * Iterates `for await (const part of stream)` and switches on `part.type`
 * (message_start, content_block_start, content_block_delta,
 * content_block_stop, message_delta, message_stop), yielding the
 * provider-neutral StreamEvent union consumed by the agentic loop.
 */

import { currentDispatch } from "../../core/sessionControl.js";
import type Anthropic from "@anthropic-ai/sdk";
import type { MessageParam, TextBlockParam } from "@anthropic-ai/sdk/resources/messages.js";
import { getAnthropicClientForProfile, getDefaultModel, DEFAULT_MAX_TOKENS } from "./client.js";
import { resolveProfile, type ModelProfile } from "./providers/profile.js";
import { profileRequestHeaders } from "./providers/authentication.js";
import { streamViaProvider, collectViaProvider } from "./providers/providerStream.js";
import type {
  AssistantMessage,
  ContentBlock,
  RedactedThinkingBlock,
  StreamEvent,
  TextBlock,
  ThinkingBlock,
  ToolUseBlock,
  Usage,
} from "../../types/message.js";
import type { ThinkingConfig, EffortLevel } from "../../utils/thinking.js";
import { requestTokenLimit, resolveRequestReasoning, validateRequestLimits } from "./providers/reasoning.js";
import { allowsPromptCaching, validateDeclaredCapabilities } from "./providers/capabilities.js";
import { writeStreamDebug } from "../../utils/streamDebug.js";
import { defineRuntimeState } from "../../state/runtimeScope.js";
import { harnessSetting } from "../../harness/active.js";
import type { ApiToolParam } from "../../tools/Tool.js";
import { normalizeToolReferencesForAPI } from "../../utils/toolSearch.js";
import { classifyAPIError, getUserFacingErrorMessage, redactConnectionMessage, toFriendlyError } from "./errors.js";
import { callWithRetry, decideRetry, getMaxRetries, sleep, type QuerySource } from "./withRetry.js";
import { applyAnthropicPromptCache, isPromptCachingDisabled } from "./promptCache.js";
import { countRequestTokens, shouldCountTokens } from "./tokenCount.js";
import { profileSecrets } from "../../trace/redact.js";
import {
  startRequestTrace,
  toolChoiceName,
  type RequestTrace,
  type RequestTraceContext,
} from "../../trace/requestTrace.js";

// ─── Request Parameters ────────────────────────────────────────────

export interface StreamRequestParams {
  /** Internal immutable connection for a request and all its retry attempts. */
  profile?: ModelProfile;
  messages: MessageParam[];
  model?: string;
  maxTokens?: number;
  system?: string;
  tools?: ApiToolParam[];
  /**
   * Whether tool search is active for this request (decided upstream by
   * `prepareToolSearchRequest`). Drives the tool_reference normalization:
   * off → every tool_reference in history is stripped (the API rejects the
   * beta shape without its header); on → only references to tools missing
   * from `tools` are stripped and the turn-boundary sibling is added.
   * Defaults to false — safe for internal single-shot callers.
   */
  toolSearchEnabled?: boolean;
  /**
   * Extra `anthropic-beta` header values requested upstream (e.g. the
   * tool-search beta). Merged with the ones this layer derives itself.
   * Ignored by non-Anthropic translators.
   */
  betaHeaders?: string[];
  /**
   * Forces a particular tool-use behavior (e.g. `{ type: "tool", name }` to
   * make the model emit exactly one structured tool call). Used by internal
   * single-shot callers like the Auto Mode classifier; optional so existing
   * callers (compaction, summaries) are unaffected when omitted.
   */
  toolChoice?: Anthropic.MessageCreateParams["tool_choice"];
  signal?: AbortSignal;
  /**
   * Foreground (user waiting) vs background (summary / title).
   * Controls whether a 529 capacity overload is retried. Defaults to
   * foreground when unset — conservative for untagged paths.
   */
  querySource?: QuerySource;
  /**
   * Extended thinking configuration.
   * When undefined the layer uses the session/default config
   * (`buildDefaultThinkingConfig()`). Pass `{ type: "disabled" }` to
   * suppress thinking for background / internal calls (compaction, etc.).
   */
  thinking?: ThinkingConfig;
  /**
   * Effort level for `output_config.effort`.
   * Only honoured for Anthropic models that support it; ignored otherwise.
   */
  effortLevel?: EffortLevel;
  /**
   * Stable identifier (the session id) sent as OpenAI `prompt_cache_key` so
   * requests sharing a prefix are routed to the same cache.
   */
  promptCacheKey?: string;
  /**
   * Single-shot calls only: mark the system prompt and tools for caching.
   * Worth it for callers that send the same prefix repeatedly (the Auto Mode
   * classifier); one-off calls would pay the cache write for nothing.
   */
  cacheStablePrefix?: boolean;
  /** What the request is for, for its request record; unset counts as the main loop. */
  trace?: RequestTraceContext;
}

// ─── Streaming Result ──────────────────────────────────────────────

export interface StreamResult {
  assistantMessage: AssistantMessage;
  usage: Usage;
  stopReason: string;
}

// ─── Core Streaming Function ───────────────────────────────────────

/**
 * One streaming attempt. Yields incremental events and returns the assembled
 * message. Unlike the public `streamMessage`, this does NOT swallow errors —
 * it lets them propagate so the retry wrapper can decide whether to re-issue
 * the request. (The retry decision must live above a single attempt.)
 */
async function* streamOnce(
  params: StreamRequestParams,
  trace?: RequestTrace,
): AsyncGenerator<StreamEvent, StreamResult> {
  // Resolve the model handle into a profile. Non-Anthropic protocols
  // (OpenAI Chat/Responses, Gemini) are translated at the edge via llm-bridge;
  // each path sources its client and model from the explicitly resolved profile.
  const profile = params.profile ?? (await resolveProfile(params.model ?? getDefaultModel()));
  if (profile.protocol !== "anthropic") {
    return yield* streamViaProvider(profile, params, trace);
  }

  profileRequestHeaders(profile);
  const model = profile.model;
  const classifier = params.trace?.purpose === "classifier";
  const maxTokens = requestTokenLimit(profile, params.maxTokens ?? DEFAULT_MAX_TOKENS, classifier);

  // ─── Thinking + interleaved beta + effort ─────────────────────────
  const reasoning = resolveRequestReasoning(
    profile,
    maxTokens,
    params.thinking,
    params.effortLevel,
    classifier ? "isolated" : "session",
  );
  const hasThinking = reasoning.enabled;

  let thinkingParam: Record<string, unknown> | undefined;
  if (hasThinking) {
    if (reasoning.adaptive) {
      thinkingParam = { type: "adaptive" };
    } else {
      const budget = reasoning.budgetTokens ?? maxTokens - 1;
      if (budget < 1024)
        throw new Error(
          "Anthropic reasoning requires maxTokens greater than 1024; increase the output limit or turn reasoning off.",
        );
      thinkingParam = { type: "enabled", budget_tokens: budget };
    }
  }

  const betaHeaders: string[] = [...(params.betaHeaders ?? [])];
  if (hasThinking && reasoning.interleaved && harnessSetting<boolean>("features.experimentalBetas")) {
    betaHeaders.push("interleaved-thinking-2025-05-14");
  }

  const effortLevel = reasoning.effort;
  let outputConfig: Record<string, unknown> | undefined;
  if (effortLevel) {
    outputConfig = { effort: effortLevel };
    if (harnessSetting<boolean>("features.experimentalBetas")) betaHeaders.push("effort-2025-11-24");
  }

  // Build the API request
  // When thinking is active, temperature must NOT be set (API requirement).
  // Endpoint identity = baseURL + model; thinking signatures are bound to the
  // endpoint that issued them, so a change strips them.
  const endpointKey = `${profile.baseURL ?? ""}|${model}`;
  const normalizedMessages = normalizeToolReferencesForAPI(
    normalizeMessagesForAPI(params.messages, model, thinkingParam !== undefined, endpointKey),
    {
      toolSearchEnabled: params.toolSearchEnabled === true,
      availableToolNames: new Set((params.tools ?? []).map((t) => t.name)),
    },
  );
  validateDeclaredCapabilities(profile, params);
  const promptCaching = allowsPromptCaching(profile) && !isPromptCachingDisabled();
  const baseParams = {
    model,
    max_tokens: maxTokens,
    stream: true as const,
    ...(promptCaching
      ? applyAnthropicPromptCache({
          system: params.system,
          tools: params.tools,
          messages: normalizedMessages,
          markMessages: true,
        })
      : {
          messages: normalizedMessages,
          ...(params.system && { system: params.system }),
          ...(params.tools && params.tools.length > 0 && { tools: params.tools }),
        }),
    ...(params.toolChoice && { tool_choice: params.toolChoice }),
  };
  // Pass thinking / output_config as extra body entries to avoid strict-SDK
  // type conflicts (they are new beta params not yet in the SDK types in all
  // versions). The SDK forwards unknown top-level keys as-is.
  const requestParams: Anthropic.MessageCreateParamsStreaming =
    baseParams as unknown as Anthropic.MessageCreateParamsStreaming;
  const extraBody: Record<string, unknown> = {};
  if (thinkingParam) extraBody.thinking = thinkingParam;
  if (outputConfig) extraBody.output_config = outputConfig;
  Object.assign(requestParams, extraBody);

  // Beta features are enabled via the `anthropic-beta` request header
  // (comma-joined), NOT a body field. Merge with any profile headers.
  const requestHeaders: Record<string, string> = {};
  if (betaHeaders.length > 0) {
    requestHeaders["anthropic-beta"] = betaHeaders.join(",");
  }

  // Log the thinking/effort params actually placed on the wire so `/think`
  // and `/effort` can be verified (EASY_AGENT_DEBUG_STREAM=1 → stream-debug.log).
  writeStreamDebug("anthropic_request", {
    model,
    baseURL: profile.baseURL,
    thinking: thinkingParam,
    output_config: outputConfig,
    betas: betaHeaders,
    promptCaching,
    hasApiKey: Boolean(profile.apiKey || profile.apiKeyHelper),
  });

  trace?.sent({
    protocol: profile.protocol,
    model,
    systemText: params.system,
    system: baseParams.system,
    tools: baseParams.tools,
    messages: baseParams.messages,
    sourceMessages: params.messages,
    body: requestParams,
    headers: requestHeaders,
    ...(profile.headers ? { profileHeaders: profile.headers } : {}),
    secrets: () => profileSecrets(profile),
    params: {
      maxTokens,
      ...(thinkingParam ? { thinking: thinkingParam } : {}),
      ...(outputConfig ? { effort: effortLevel } : {}),
      betas: betaHeaders,
      ...(params.toolChoice ? { toolChoice: toolChoiceName(params.toolChoice) } : {}),
      toolSearch: params.toolSearchEnabled === true,
      promptCaching,
      cacheMarkers: 0,
      promptCacheKey: false,
    },
  });

  const client = getAnthropicClientForProfile(profile);
  // Initiate the stream
  const stream = client.messages.stream(requestParams, {
    signal: params.signal,
    ...(Object.keys(requestHeaders).length > 0 ? { headers: requestHeaders } : {}),
  });

  // Count the request as sent, beside it: the count never delays or fails it.
  if (trace?.wantsTokenCount && shouldCountTokens(profile)) {
    trace.tokenCount(
      countRequestTokens(
        client,
        profile,
        {
          model,
          system: baseParams.system,
          tools: baseParams.tools,
          messages: baseParams.messages,
          ...(thinkingParam ? { thinking: thinkingParam } : {}),
          ...(outputConfig ? { outputConfig } : {}),
          ...(params.toolChoice ? { toolChoice: params.toolChoice } : {}),
        },
        requestHeaders,
      ),
    );
  }

  // State accumulators — mirrors the pattern in claude.ts.
  //
  // IMPORTANT: tool_use input JSON must be tracked *per content-block index*.
  // A single shared string breaks as soon as two tool_use blocks overlap —
  // e.g. provider emits `content_block_start` for block 1 before the
  // `content_block_stop` of block 0. In that case the shared buffer gets
  // reset / cross-populated and tools end up with empty or swapped inputs.
  const contentBlocks: ContentBlock[] = [];
  const toolInputJsonByIndex = new Map<number, string>();
  let messageId = "";
  let stopReason = "";

  const usage: Usage = {
    input_tokens: 0,
    output_tokens: 0,
  };

  writeStreamDebug("request", {
    model,
    messageCount: params.messages.length,
    toolNames: params.tools?.map((t) => t.name),
  });

  for await (const event of stream) {
    writeStreamDebug("event", event);
    trace?.streamEvent(event);
    switch (event.type) {
      // ── Message lifecycle ──────────────────────────────
      case "message_start": {
        messageId = event.message.id;
        // Capture initial usage (input token count + cache tokens)
        if (event.message.usage) {
          usage.input_tokens = event.message.usage.input_tokens;
          usage.output_tokens = event.message.usage.output_tokens;
          const u = event.message.usage as unknown as Record<string, unknown>;
          if (typeof u.cache_creation_input_tokens === "number") {
            usage.cache_creation_input_tokens = u.cache_creation_input_tokens;
          }
          if (typeof u.cache_read_input_tokens === "number") {
            usage.cache_read_input_tokens = u.cache_read_input_tokens;
          }
        }
        yield { type: "message_start", messageId };
        break;
      }

      case "message_delta": {
        // Final usage update + stop reason
        if (event.usage) {
          usage.output_tokens = event.usage.output_tokens;
          // Some providers (e.g. MiniMax) report input_tokens in message_delta
          // rather than message_start — pick it up as a fallback.
          const du = event.usage as unknown as Record<string, unknown>;
          if (typeof du.input_tokens === "number" && du.input_tokens > 0) {
            usage.input_tokens = du.input_tokens;
          }
          if (typeof du.cache_creation_input_tokens === "number") {
            usage.cache_creation_input_tokens = du.cache_creation_input_tokens;
          }
          if (typeof du.cache_read_input_tokens === "number") {
            usage.cache_read_input_tokens = du.cache_read_input_tokens;
          }
        }
        stopReason = event.delta.stop_reason ?? "";
        break;
      }

      case "message_stop": {
        // Stream complete — yield the final done event
        yield { type: "message_done", stopReason, usage };
        break;
      }

      // ── Content block lifecycle ────────────────────────
      case "content_block_start": {
        const index = event.index;

        if (event.content_block.type === "text") {
          contentBlocks[index] = {
            type: "text",
            text: "",
          };
        } else if (event.content_block.type === "thinking") {
          // Preserve thinking blocks so we can echo them (with their
          // signature) back to the model on the next turn. Some providers
          // (e.g. MiniMax) and Anthropic's extended-thinking mode will
          // behave erratically — duplicating tool calls or emitting empty
          // inputs — if the prior turn's thinking is missing from history.
          const tb = event.content_block as { thinking?: string };
          contentBlocks[index] = {
            type: "thinking",
            thinking: tb.thinking ?? "",
          };
          yield { type: "thinking_start" };
        } else if ((event.content_block.type as string) === "redacted_thinking") {
          const rtb = event.content_block as { data?: string };
          const rtBlock: RedactedThinkingBlock = {
            type: "redacted_thinking",
            data: rtb.data ?? "",
          };
          contentBlocks[index] = rtBlock;
          yield { type: "redacted_thinking", data: rtBlock.data };
        } else if (event.content_block.type === "tool_use") {
          const block = event.content_block;
          // Some providers pre-populate the full input object on start
          // instead of streaming it via input_json_delta. Preserve whatever
          // is already there so we don't overwrite a valid non-empty input
          // with `{}` at content_block_stop.
          const seedInput =
            block.input && typeof block.input === "object" ? (block.input as Record<string, unknown>) : {};
          contentBlocks[index] = {
            type: "tool_use",
            id: block.id,
            name: block.name,
            input: seedInput,
          };
          toolInputJsonByIndex.set(index, "");
          yield { type: "tool_use_start", id: block.id, name: block.name };
        }
        break;
      }

      case "content_block_delta": {
        const delta = event.delta;
        const index = event.index;

        if (delta.type === "text_delta") {
          // Accumulate text
          const block = contentBlocks[index] as TextBlock;
          block.text += delta.text;
          yield { type: "text", text: delta.text };
        } else if ((delta as { type: string }).type === "thinking_delta") {
          const block = contentBlocks[index] as ThinkingBlock | undefined;
          if (block && block.type === "thinking") {
            const chunk = (delta as unknown as { thinking: string }).thinking ?? "";
            block.thinking += chunk;
            yield { type: "thinking_delta", thinking: chunk };
          }
        } else if ((delta as { type: string }).type === "signature_delta") {
          const block = contentBlocks[index] as ThinkingBlock | undefined;
          if (block && block.type === "thinking") {
            const sig = (delta as unknown as { signature: string }).signature ?? "";
            block.signature = (block.signature ?? "") + sig;
          }
        } else if (delta.type === "input_json_delta") {
          // Accumulate tool input JSON **per block index** — blocks may
          // overlap on some providers, so we must never share one buffer.
          const prev = toolInputJsonByIndex.get(index) ?? "";
          toolInputJsonByIndex.set(index, prev + delta.partial_json);
          const idBlock = contentBlocks[index];
          if (idBlock && idBlock.type === "tool_use") {
            yield {
              type: "tool_use_input",
              id: (idBlock as ToolUseBlock).id,
              partial_json: delta.partial_json,
            };
          }
        }
        break;
      }

      case "content_block_stop": {
        const index = event.index;
        const block = contentBlocks[index];
        const accumulated = toolInputJsonByIndex.get(index);
        if (block && block.type === "tool_use" && accumulated) {
          try {
            block.input = JSON.parse(accumulated);
          } catch {
            // Keep the raw string so callers can surface it for debugging
            // rather than silently pretending the call had no input.
            block.input = { _raw: accumulated };
          }
        }
        if (block && block.type === "thinking") {
          yield {
            type: "thinking_done",
            thinking: (block as ThinkingBlock).thinking,
            signature: (block as ThinkingBlock).signature,
          };
        }
        toolInputJsonByIndex.delete(index);
        break;
      }
    }
  }

  writeStreamDebug("assembled", {
    stopReason,
    blockCount: contentBlocks.filter(Boolean).length,
    blocks: contentBlocks.filter(Boolean).map((b) => {
      if (b.type === "tool_use") {
        return { type: "tool_use", id: b.id, name: b.name, input: b.input };
      }
      if (b.type === "thinking") {
        return {
          type: "thinking",
          length: (b as ThinkingBlock).thinking.length,
          hasSignature: Boolean((b as ThinkingBlock).signature),
        };
      }
      return { type: "text", length: (b as TextBlock).text.length };
    }),
  });

  // Return the fully assembled assistant message
  return {
    assistantMessage: {
      role: "assistant",
      content: contentBlocks.filter((block): block is ContentBlock => Boolean(block)),
    },
    usage,
    stopReason,
  };
}

// ─── Public Streaming Function (with retry) ────────────────────────

/**
 * Send a streaming request to the Anthropic API and yield StreamEvents,
 * transparently retrying transient failures (429 / 5xx / network) with
 * exponential backoff before any content is surfaced.
 *
 * This is the main communication primitive — everything else builds on top.
 *
 * Retry safety: an attempt is only retried while it has NOT yet yielded any
 * content (text / tool_use). The first-party API surfaces transient errors at
 * connection time — on the first pull of the underlying SSE stream, before our
 * own events flow — so in practice the retry happens cleanly. If an error
 * arrives mid-stream (after content), we don't replay; we surface it, because
 * silently re-running would duplicate already-shown output.
 *
 * On a non-retryable error, or once retries are exhausted, we yield a single
 * `error` event carrying a friendly, category-tagged message (matching the
 * pre-Stage-27 contract: the caller sees one `error` event and stops).
 */
export async function* streamMessage(params: StreamRequestParams): AsyncGenerator<StreamEvent, StreamResult> {
  params = { ...params, profile: params.profile ?? (await resolveProfile(params.model ?? getDefaultModel())) };
  const maxRetries = getMaxRetries();
  const model = params.model ?? getDefaultModel();
  const trace = startRequestTrace(params.trace, model);
  let attempt = 0;
  let consecutive529 = 0;

  // eslint-disable-next-line no-constant-condition
  while (true) {
    attempt++;
    const inner = streamOnce(params, trace);
    let hasYieldedContent = false;

    try {
      while (true) {
        const { value, done } = await inner.next();
        if (done) {
          trace.complete(value);
          return value;
        }
        if (value.type === "message_start") trace.firstEvent();
        if (value.type === "text" || value.type === "tool_use_start" || value.type === "tool_use_input") {
          hasYieldedContent = true;
        }
        yield value;
      }
    } catch (error) {
      writeStreamDebug("stream_error", {
        attempt,
        message: redactConnectionMessage(error instanceof Error ? error.message : String(error), params.profile),
      });

      // Aborted requests are never retried — surface the original error and
      // stop, preserving the pre-Stage-27 abort behavior.
      if (params.signal?.aborted) {
        trace.fail("aborted");
        yield {
          type: "error",
          error: error instanceof Error ? error : new Error(String(error)),
          category: "aborted",
        };
        return errorStreamResult();
      }

      const decision = decideRetry(error, attempt, {
        maxRetries,
        querySource: params.querySource,
        consecutive529,
      });
      consecutive529 = decision.consecutive529;

      // Only retry if the decision allows it AND nothing has been streamed yet
      // (re-running after partial output would duplicate visible content).
      if (decision.retry && !hasYieldedContent) {
        trace.retry({ attempt, category: classifyAPIError(error), delayMs: decision.delayMs });
        yield {
          type: "retry",
          attempt,
          maxRetries,
          delayMs: decision.delayMs,
          errorMessage: getUserFacingErrorMessage(error, model, params.profile),
          category: classifyAPIError(error),
        };
        await sleep(decision.delayMs, params.signal);
        const dispatch = currentDispatch();
        while (dispatch?.paused && !params.signal?.aborted) await dispatch.wait(params.signal);
        continue;
      }

      // Non-retryable, exhausted, or mid-stream failure → surface friendly.
      trace.fail(classifyAPIError(error));
      yield {
        type: "error",
        error: toFriendlyError(error, model, params.profile),
        category: classifyAPIError(error),
      };
      return errorStreamResult();
    }
  }
}

/** Empty result returned after a surfaced error (callers stop on the event). */
function errorStreamResult(): StreamResult {
  return {
    assistantMessage: { role: "assistant", content: [] },
    usage: { input_tokens: 0, output_tokens: 0 },
    stopReason: "error",
  };
}

// ─── Convenience: Non-streaming single-shot ────────────────────────

/**
 * Simple non-streaming call for quick one-off requests.
 * Useful for internal tasks (compaction, classification) where
 * we don't need incremental output.
 */
export async function createMessage(
  params: StreamRequestParams,
): Promise<{ content: ContentBlock[]; usage: Usage; stopReason: string }> {
  params = { ...params, profile: params.profile ?? (await resolveProfile(params.model ?? getDefaultModel())) };
  const trace = startRequestTrace(params.trace, params.model ?? getDefaultModel());
  try {
    const result = await createMessageTraced(params, trace);
    trace.complete(result);
    return result;
  } catch (error) {
    const timedOut = params.signal?.reason?.name === "TimeoutError";
    trace.fail(timedOut ? "api_timeout" : params.signal?.aborted ? "aborted" : classifyAPIError(error));
    if (error instanceof Error) {
      error.message = redactConnectionMessage(error.message, params.profile);
      if (error.stack) error.stack = redactConnectionMessage(error.stack, params.profile);
    }
    throw error;
  }
}

async function createMessageTraced(
  params: StreamRequestParams,
  trace: RequestTrace,
): Promise<{ content: ContentBlock[]; usage: Usage; stopReason: string }> {
  const profile = params.profile ?? (await resolveProfile(params.model ?? getDefaultModel()));
  validateDeclaredCapabilities(profile, params);
  const onRetry = ({ attempt, delayMs, category }: { attempt: number; delayMs: number; category: string }) => {
    trace.retry({ attempt, category, delayMs });
    writeStreamDebug("createMessage_retry", { attempt, delayMs, category });
  };

  // Non-Anthropic profiles have no native non-streaming primitive here; drain
  // the translated provider stream into a single result, with the same
  // transient-failure resilience as the Anthropic branch below.
  if (profile.protocol !== "anthropic") {
    return await callWithRetry(() => collectViaProvider(profile, params, trace), {
      querySource: params.querySource ?? "background",
      ...(params.signal ? { signal: params.signal } : {}),
      onRetry,
    });
  }

  profileRequestHeaders(profile);
  const model = profile.model;
  const maxTokens = requestTokenLimit(
    profile,
    params.maxTokens ?? DEFAULT_MAX_TOKENS,
    params.trace?.purpose === "classifier",
  );

  validateRequestLimits(profile, maxTokens);

  // Single-shot calls (compaction summaries, etc.) get the same transient-
  // failure resilience as streaming, via the shared backoff policy. These are
  // background work — nobody is blocking on the result — so a 529 capacity
  // overload bails fast instead of amplifying load.
  // Background single-shot calls never enable thinking, so normalize the
  // history with thinkingOn=false: this strips signatures + trailing/orphan
  // thinking blocks that would otherwise 400 a thinking-disabled request.
  // Single-shot callers default to tool search off. Explicitly enabled
  // callers get the same reference normalization as the streaming path.
  const bgMessages = normalizeToolReferencesForAPI(normalizeMessagesForAPI(params.messages, model, false), {
    toolSearchEnabled: params.toolSearchEnabled === true,
    availableToolNames: new Set((params.tools ?? []).map((t) => t.name)),
  });
  const cachePrefix = params.cacheStablePrefix === true && allowsPromptCaching(profile) && !isPromptCachingDisabled();
  const prompt: { system?: string | TextBlockParam[]; tools?: ApiToolParam[]; messages: MessageParam[] } = cachePrefix
    ? applyAnthropicPromptCache({
        system: params.system,
        tools: params.tools,
        messages: bgMessages,
        markMessages: false,
      })
    : {
        messages: bgMessages,
        ...(params.system && { system: params.system }),
        ...(params.tools && params.tools.length > 0 && { tools: params.tools }),
      };
  const body = {
    model,
    max_tokens: maxTokens,
    ...prompt,
    ...(params.toolChoice && { tool_choice: params.toolChoice }),
  } as Anthropic.MessageCreateParamsNonStreaming;
  const response = await callWithRetry(
    () => {
      trace.sent({
        protocol: profile.protocol,
        model,
        systemText: params.system,
        system: prompt.system,
        tools: prompt.tools,
        messages: prompt.messages,
        sourceMessages: params.messages,
        body,
        ...(params.betaHeaders?.length ? { headers: { "anthropic-beta": params.betaHeaders.join(",") } } : {}),
        ...(profile.headers ? { profileHeaders: profile.headers } : {}),
        secrets: () => profileSecrets(profile),
        params: {
          maxTokens,
          betas: params.betaHeaders ?? [],
          ...(params.toolChoice ? { toolChoice: toolChoiceName(params.toolChoice) } : {}),
          toolSearch: params.toolSearchEnabled === true,
          promptCaching: cachePrefix,
          cacheMarkers: 0,
          promptCacheKey: false,
        },
      });
      const client = getAnthropicClientForProfile(profile);
      const options = {
        ...(params.betaHeaders?.length ? { headers: { "anthropic-beta": params.betaHeaders.join(",") } } : {}),
        ...(params.signal ? { signal: params.signal } : {}),
      };
      return client.messages.create(body, Object.keys(options).length > 0 ? options : undefined);
    },
    {
      querySource: params.querySource ?? "background",
      ...(params.signal ? { signal: params.signal } : {}),
      onRetry,
    },
  );

  const contentBlocks: ContentBlock[] = response.content.map((block) => {
    if (block.type === "text") {
      return { type: "text" as const, text: block.text };
    } else if (block.type === "tool_use") {
      return {
        type: "tool_use" as const,
        id: block.id,
        name: block.name,
        input: block.input as Record<string, unknown>,
      };
    } else if (block.type === "thinking") {
      const tb = block as unknown as { thinking: string; signature?: string };
      return { type: "thinking" as const, thinking: tb.thinking, signature: tb.signature };
    } else if ((block.type as string) === "redacted_thinking") {
      const rtb = block as unknown as { data: string };
      return { type: "redacted_thinking" as const, data: rtb.data };
    }
    return { type: "text" as const, text: "" };
  });

  const usageResult: Usage = {
    input_tokens: response.usage.input_tokens,
    output_tokens: response.usage.output_tokens,
  };
  const ru = response.usage as unknown as Record<string, unknown>;
  if (typeof ru.cache_creation_input_tokens === "number") {
    usageResult.cache_creation_input_tokens = ru.cache_creation_input_tokens;
  }
  if (typeof ru.cache_read_input_tokens === "number") {
    usageResult.cache_read_input_tokens = ru.cache_read_input_tokens;
  }

  return {
    content: contentBlocks,
    usage: usageResult,
    stopReason: response.stop_reason ?? "end_turn",
  };
}

// ─── Historical normalization pipeline ────────────────────────────────
//
// Post-processing that prevents 400 errors when thinking blocks are in the
// conversation history:
//   1. Strip trailing thinking/redacted_thinking blocks from the last
//      assistant message (API rejects them if they trail the content).
//   2. Filter out "orphan" thinking-only assistant messages (a message
//      that contains ONLY thinking/redacted_thinking blocks and no text
//      or tool_use — the API treats this as empty and errors).
//   3. When thinking is disabled in the current turn, strip signatures
//      from thinking blocks so the API doesn't try to validate them.

function isThinkingOnlyContent(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  if (content.length === 0) return false;
  return content.every(
    (b: unknown) =>
      typeof b === "object" &&
      b !== null &&
      ((b as { type?: string }).type === "thinking" || (b as { type?: string }).type === "redacted_thinking"),
  );
}

// Per-runtime memo of the endpoint identity that issued the thinking
// signatures currently in history. When the active endpoint changes
// (different baseURL / model), the stored signatures are invalid — the API
// rejects them with a 400 — so we strip them. Another runtime's requests
// must not count as a switch.
const endpointMemo = defineRuntimeState("lastEndpointKey", () => ({ key: undefined as string | undefined }));

/**
 * Normalize the conversation history before sending to the Anthropic API.
 *
 * @param messages     Raw MessageParam array from the session store.
 * @param model        The target model (unused today, kept for future routing).
 * @param thinkingOn   Whether thinking is enabled in the current request.
 *                     When false we strip signature fields from thinking blocks
 *                     to avoid the API rejecting stale cryptographic signatures.
 * @param endpointKey  Identity of the active endpoint (baseURL + model). When it
 *                     differs from the previous request, thinking signatures are
 *                     stripped because they're bound to the issuing endpoint.
 */
export function normalizeMessagesForAPI(
  messages: MessageParam[],
  _model: string,
  thinkingOn: boolean,
  endpointKey?: string,
): MessageParam[] {
  let normalized = messages.slice();

  // Detect an endpoint switch: signatures from the previous endpoint are
  // invalid on the new one, so strip them this request.
  const memo = endpointMemo();
  const endpointChanged = endpointKey !== undefined && memo.key !== undefined && endpointKey !== memo.key;
  if (endpointKey !== undefined) {
    memo.key = endpointKey;
  }
  const stripSignatures = !thinkingOn || endpointChanged;

  // 1) Filter orphan thinking-only assistant messages
  normalized = normalized.filter((msg) => {
    if (msg.role !== "assistant") return true;
    if (isThinkingOnlyContent(msg.content)) return false;
    return true;
  });

  // 2) Strip trailing thinking/redacted_thinking blocks from the last
  //    assistant message. The API rejects an assistant turn if its last
  //    content block is a thinking block with no following text/tool_use.
  const last = normalized[normalized.length - 1];
  if (last && last.role === "assistant" && Array.isArray(last.content)) {
    const content = last.content as unknown as Array<{ type?: string }>;
    let trimIndex = content.length - 1;
    while (
      trimIndex >= 0 &&
      (content[trimIndex]?.type === "thinking" || content[trimIndex]?.type === "redacted_thinking")
    ) {
      trimIndex--;
    }
    if (trimIndex < content.length - 1) {
      const trimmed =
        trimIndex >= 0 ? content.slice(0, trimIndex + 1) : [{ type: "text", text: "[No message content]" }];
      normalized = [...normalized.slice(0, -1), { ...last, content: trimmed as unknown as MessageParam["content"] }];
    }
  }

  // 3) Strip signatures from history thinking blocks when thinking is off
  //    OR the endpoint changed — the API validates signatures against the
  //    issuing endpoint/key and rejects stale ones with a 400.
  if (stripSignatures) {
    normalized = normalized.map((msg) => {
      if (msg.role !== "assistant" || !Array.isArray(msg.content)) return msg;
      const blocks = msg.content as unknown as Array<Record<string, unknown>>;
      const newContent = blocks.map((block) => {
        if (block["type"] === "thinking" && block["signature"] !== undefined) {
          const { signature: _sig, ...rest } = block;
          return rest;
        }
        return block;
      });
      return { ...msg, content: newContent as unknown as MessageParam["content"] };
    });
  }

  return normalized;
}
