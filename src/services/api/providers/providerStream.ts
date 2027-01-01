/**
 * Provider streaming — the non-Anthropic edge.
 *
 * Strategy: keep the entire upper stack speaking Anthropic. For a profile whose
 * protocol is OpenAI (Chat or Responses) or Gemini, we:
 *
 *   1. Build an Anthropic request from the (already Anthropic-shaped) params and
 *      translate it to the target protocol with `llm-bridge` (zero-dependency,
 *      handles messages / tools / thinking / multimodal).
 *   2. `fetch` the provider's streaming endpoint directly — so retries, abort,
 *      and error classification stay under our control (reused from streaming.ts).
 *   3. Parse the provider SSE stream back into `llm-bridge` universal events and
 *      map them onto our normalized `StreamEvent` union + assembled message.
 *
 * The output is byte-for-byte the same `StreamEvent` sequence + `StreamResult`
 * the Anthropic path produces, so agenticLoop / tools / UI need zero changes.
 */

import {
  toUniversal,
  fromUniversal,
  parseOpenAIStream,
  parseOpenAIResponsesStream,
  parseGoogleStream,
  type ProviderType,
  type UniversalStreamEvent,
  type AnthropicBody,
} from "llm-bridge";
import { APIError } from "@anthropic-ai/sdk";

import { DEFAULT_MAX_TOKENS } from "../client.js";
import type { StreamRequestParams, StreamResult } from "../streaming.js";
import { toolChoiceName, type RequestTrace } from "../../../trace/requestTrace.js";
import type { MessageParam } from "@anthropic-ai/sdk/resources/messages.js";
import { getProfileBaseURL, type ModelProfile } from "./profile.js";
import type {
  ContentBlock,
  StreamEvent,
  TextBlock,
  ThinkingBlock,
  ToolUseBlock,
  Usage,
} from "../../../types/message.js";
import { writeStreamDebug } from "../../../utils/streamDebug.js";
import { type EffortLevel, reasoningSettings } from "../../../utils/thinking.js";
import { hasTaskBudget, requestTokenLimit, resolveRequestReasoning } from "./reasoning.js";
import { allowsPromptCaching, validateDeclaredCapabilities } from "./capabilities.js";
import {
  applyCachedPromptTokens,
  normalizeStopReason,
  observeOpenAIChatStream,
  requireStreamEnd,
} from "./translateShared.js";
import { renderToolReferencesAsText, stripDeferLoading } from "../../../utils/toolSearch.js";
import {
  buildGeminiContents,
  isThoughtSignatureError,
  flattenGeminiToolHistory,
  assembleGemini,
} from "./geminiTranslate.js";
import { universalToOpenAIChatMessages, universalToOpenAIResponsesInput } from "./openaiTranslate.js";
import { assembleOpenAIResponses } from "./openaiResponsesNative.js";
import { isPromptCachingDisabled } from "../promptCache.js";
import {
  historyForRequest,
  rememberChatContinuation,
  chatOrigin,
  chatError,
  withChatContinuations,
} from "../thinkingHistory.js";
import { profileRequestHeaders } from "./authentication.js";
import { profileSecrets } from "../../../trace/redact.js";

// ─── Protocol → llm-bridge provider + endpoint defaults ────────────────────

const LLM_BRIDGE_PROVIDER: Record<Exclude<ModelProfile["protocol"], "anthropic">, ProviderType> = {
  "openai-chat": "openai",
  "openai-responses": "openai-responses",
  gemini: "google",
};

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

/**
 * Map an app effort level to the OpenAI `reasoning_effort` value.
 * App levels are low|medium|high|max; OpenAI accepts
 * minimal|low|medium|high|xhigh, so `max` maps to `xhigh`.
 * Source: doc/CURL_EXAMPLES.md §1–§2.
 */
function toOpenAIReasoningEffort(level: EffortLevel): string {
  return level === "max" ? "xhigh" : level;
}

/**
 * Map an app effort level to the Gemini `thinkingLevel` value.
 * Gemini accepts minimal|low|medium|high (no xhigh/max), so `max` clamps
 * to `high`. Source: doc/CURL_EXAMPLES.md §3.
 */
function toGeminiThinkingLevel(level: EffortLevel): string {
  return level === "max" ? "high" : level;
}

/**
 * Resolve the reasoning-effort string to send to an OpenAI-protocol provider.
 * Precedence mirrors the Anthropic path: an explicit request/session effort
 * wins; otherwise `/think off` (disabled) maps to the lowest ("minimal") so
 * the toggle is observable, and the default (thinking on, no effort) sends
 * nothing so the server applies its own reasoning default.
 */

/**
 * Whether extended thinking is active for this request (mirrors the
 * Anthropic path's `hasThinking` gate). Used only to decide whether to
 * request a reasoning *summary* on the Responses API — without
 * `reasoning.summary`, the API returns an opaque reasoning item with no text
 * at all, so `/think` has no observable effect no matter how the response
 * stream is parsed. Chat Completions has no summary equivalent and never
 * returns reasoning content regardless (doc/CURL_EXAMPLES.md §1).
 */

/**
 * Whether to send OpenAI `prompt_cache_key`. The official API documents it;
 * OpenAI-compatible servers may reject unknown fields, so other endpoints
 * opt in with the profile's `promptCacheKey: true`.
 */
export function shouldSendPromptCacheKey(profile: ModelProfile): boolean {
  if (profile.protocol !== "openai-chat" && profile.protocol !== "openai-responses") return false;
  if (isPromptCachingDisabled()) return false;
  if (!allowsPromptCaching(profile)) return false;
  const option = profile.protocolOptions?.[profile.protocol]?.promptCacheKey;
  if (option !== undefined) return option;
  try {
    return new URL(getProfileBaseURL(profile)).hostname === "api.openai.com";
  } catch {
    return false;
  }
}

type ProviderRequestParams = StreamRequestParams & {
  /** A setup probe never inherits the current conversation's reasoning settings. */
  connectionProbe?: boolean;
  replayed?: Set<object>;
};

interface PreparedRequest {
  provider: ProviderType;
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  chatOrigin?: string;
  /** The Anthropic-shaped request that was translated into `body`. */
  source: { system?: string; tools?: object[]; messages: MessageParam[]; maxTokens: number };
}

/** Translate Anthropic-shaped params into a ready-to-fetch provider request. */
export function prepareRequest(profile: ModelProfile, params: ProviderRequestParams): PreparedRequest {
  validateDeclaredCapabilities(profile, params);
  if (profile.protocol === "anthropic") {
    // Defensive: callers route anthropic elsewhere. Keep the type total.
    throw new Error("prepareRequest called with anthropic profile");
  }
  const provider = LLM_BRIDGE_PROVIDER[profile.protocol];

  // ToolSearch fallback for providers without server-side tool_reference
  // expansion: render each reference as the <functions> block the model
  // already knows from the prompt head, and drop the beta-only
  // `defer_loading` field (unknown keys 400 on strict endpoints).
  const providerTools = params.tools && params.tools.length > 0 ? stripDeferLoading(params.tools) : undefined;
  const history = historyForRequest(params.messages, { gemini: profile.protocol === "gemini" });
  const providerMessages = renderToolReferencesAsText(history, params.tools ?? []);

  const taskBudget = hasTaskBudget(params.trace?.purpose);
  const maxTokens = requestTokenLimit(profile, params.maxTokens ?? DEFAULT_MAX_TOKENS, taskBudget);
  const reasoning = resolveRequestReasoning(
    profile,
    maxTokens,
    params.thinking,
    params.effortLevel,
    params.connectionProbe || taskBudget ? "isolated" : "session",
  );
  const source = {
    ...(params.system ? { system: params.system } : {}),
    ...(providerTools ? { tools: providerTools } : {}),
    messages: providerMessages,
    maxTokens,
  };
  const anthropicBody = {
    model: profile.model,
    max_tokens: maxTokens,
    messages: providerMessages,
    ...(params.system ? { system: params.system } : {}),
    ...(providerTools ? { tools: providerTools } : {}),
    ...(params.toolChoice ? { tool_choice: params.toolChoice } : {}),
  } as unknown as AnthropicBody;

  const universal = toUniversal("anthropic", anthropicBody);
  const translated = fromUniversal(provider, universal) as unknown as Record<string, unknown>;

  // A named choice has a different wire shape on each API. The bridge
  // emits a bare name on both OpenAI paths and disables calls on Gemini.
  if (params.toolChoice?.type === "tool") {
    const { name } = params.toolChoice;
    switch (profile.protocol) {
      case "openai-chat":
        translated.tool_choice = { type: "function", function: { name } };
        break;
      case "openai-responses":
        translated.tool_choice = { type: "function", name };
        break;
      case "gemini":
        translated.toolConfig = { functionCallingConfig: { mode: "ANY", allowedFunctionNames: [name] } };
        break;
    }
  }

  const headers = profileRequestHeaders(profile);

  if (profile.protocol === "gemini") {
    // Rebuild `contents` from our own blocks so each functionCall keeps its
    // exact thoughtSignature + id and thinking parts are not fabricated back
    // (llm-bridge mishandles both, breaking Gemini-3 multi/parallel tool turns).
    translated.contents = buildGeminiContents(providerMessages);

    // Request-side thinking. Gemini expresses thinking via
    // generationConfig.thinkingConfig — includeThoughts surfaces the
    // `thought` parts. The effort level maps to `thinkingLevel`; the legacy
    // numeric `thinkingBudget` is only used when an explicit budget is set
    // (and never alongside thinkingLevel, which 400s per doc §3).
    // Source: doc/CURL_EXAMPLES.md §3.
    if (reasoning.enabled || reasoning.off === "budget-zero") {
      const genConfig = (translated.generationConfig as Record<string, unknown>) ?? {};
      const thinkingConfig: Record<string, unknown> =
        reasoning.off === "budget-zero" ? { thinkingBudget: 0, includeThoughts: false } : { includeThoughts: true };
      const effort = reasoning.effort;
      if (effort) {
        thinkingConfig.thinkingLevel = toGeminiThinkingLevel(effort);
      } else if (reasoning.budgetTokens !== undefined) {
        thinkingConfig.thinkingBudget = reasoning.budgetTokens;
      }
      genConfig.thinkingConfig = thinkingConfig;
      translated.generationConfig = genConfig;
    }

    const base = stripTrailingSlash(getProfileBaseURL(profile));
    const url = `${base}/models/${encodeURIComponent(profile.model)}:streamGenerateContent?alt=sse`;
    return {
      provider,
      url,
      headers: {
        "content-type": "application/json",
        ...headers,
      },
      body: translated,
      source,
    };
  }

  // OpenAI Chat Completions / Responses
  const base = stripTrailingSlash(getProfileBaseURL(profile));
  const path = profile.protocol === "openai-responses" ? "/responses" : "/chat/completions";
  const body: Record<string, unknown> = { ...translated, stream: true };
  // Request-side reasoning effort. Chat Completions takes a top-level
  // `reasoning_effort` string; the Responses API takes a nested `reasoning.effort`.
  // Source: doc/CURL_EXAMPLES.md §1–§2.
  const reasoningEffort =
    reasoning.off === "none" ? "none" : reasoning.effort ? toOpenAIReasoningEffort(reasoning.effort) : undefined;
  if (profile.protocol === "openai-responses") {
    // Rebuild `input[]` from the universal IR so multi-turn tool calls keep
    // their function_call / function_call_output pairing (llm-bridge drops it).
    body.input = universalToOpenAIResponsesInput(universal);
    const thinkingOn = reasoning.enabled;
    if (reasoningEffort || thinkingOn) {
      body.reasoning = {
        ...(reasoningEffort ? { effort: reasoningEffort } : {}),
        // Request a visible reasoning summary — see isThinkingActive's doc
        // comment for why this is required for `/think` to have any
        // observable effect on this protocol.
        ...(thinkingOn ? { summary: "auto" } : {}),
      };
    }
  } else {
    // openai-chat: rebuild `messages[]` so tool results become `role:"tool"`
    // messages carrying tool_call_id (llm-bridge mis-emits these).
    body.messages = universalToOpenAIChatMessages(universal);
    // Ask for a final usage chunk so token accounting matches the Anthropic path.
    body.stream_options = { include_usage: true };
    if (reasoningEffort) body.reasoning_effort = reasoningEffort;
  }
  if (params.promptCacheKey && shouldSendPromptCacheKey(profile)) body.prompt_cache_key = params.promptCacheKey;
  return {
    provider,
    url: base + path,
    ...(profile.protocol === "openai-chat" &&
    providerTools?.length &&
    !taskBudget &&
    !params.connectionProbe &&
    !reasoning.off &&
    reasoningSettings(params.thinking, params.effortLevel).mode !== "off"
      ? { chatOrigin: chatOrigin(profile, base, headers) }
      : {}),
    headers: {
      "content-type": "application/json",
      ...headers,
    },
    body,
    source,
  };
}

/** Parse accumulated tool-call argument JSON into a block's `input`. */
function finalizeToolInput(block: ToolUseBlock | undefined, accumulated: string | undefined): void {
  if (!block || !accumulated || accumulated.trim().length === 0) return;
  try {
    block.input = JSON.parse(accumulated);
  } catch {
    block.input = { _raw: accumulated };
  }
}

function parserFor(provider: ProviderType): (s: ReadableStream) => AsyncGenerator<UniversalStreamEvent> {
  switch (provider) {
    case "openai":
      return parseOpenAIStream;
    case "openai-responses":
      return parseOpenAIResponsesStream;
    case "google":
      return parseGoogleStream;
    default:
      // "anthropic" never reaches here.
      return parseOpenAIStream;
  }
}

// ─── Core: one streaming attempt against a non-Anthropic provider ──────────

/**
 * One streaming attempt. Yields the same `StreamEvent`s as the Anthropic path
 * and returns the assembled `StreamResult`. Errors propagate (NOT swallowed) so
 * the shared retry wrapper in streaming.ts can decide whether to re-issue.
 */
export async function* streamViaProvider(
  profile: ModelProfile,
  params: ProviderRequestParams,
  trace?: RequestTrace,
): AsyncGenerator<StreamEvent, StreamResult> {
  const prepared = prepareRequest(profile, params);
  // Trace and debug records use the ordinary request. Only the serialized
  // fetch body may contain the provider's private continuation field.
  const replayed = params.replayed ?? new Set<object>();
  const bodyText = JSON.stringify(
    prepared.chatOrigin
      ? withChatContinuations(prepared.body, prepared.source.messages, prepared.chatOrigin, replayed)
      : prepared.body,
  );

  writeStreamDebug("provider_request", {
    protocol: profile.protocol,
    model: profile.model,
    url: prepared.url,
    messageCount: params.messages.length,
    toolNames: params.tools?.map((t) => t.name),
    hasAuthHeader: Boolean(prepared.headers.authorization || prepared.headers["x-goog-api-key"]),
    // Reasoning/thinking params actually placed on the wire (for /think + /effort verification).
    reasoning_effort: prepared.body.reasoning_effort,
    reasoning: prepared.body.reasoning,
    thinkingConfig: (prepared.body.generationConfig as Record<string, unknown> | undefined)?.thinkingConfig,
  });

  const thinking =
    prepared.body.reasoning ??
    prepared.body.reasoning_effort ??
    (prepared.body.generationConfig as Record<string, unknown> | undefined)?.thinkingConfig;
  trace?.sent({
    protocol: profile.protocol,
    model: profile.model,
    systemText: prepared.source.system,
    system: prepared.source.system,
    tools: prepared.source.tools,
    messages: prepared.source.messages,
    sourceMessages: params.messages,
    params: {
      maxTokens: prepared.source.maxTokens,
      ...(thinking !== undefined ? { thinking } : {}),
      betas: [],
      ...(params.toolChoice ? { toolChoice: toolChoiceName(params.toolChoice) } : {}),
      toolSearch: params.toolSearchEnabled === true,
      promptCaching: !isPromptCachingDisabled(),
      cacheMarkers: 0,
      promptCacheKey: "prompt_cache_key" in prepared.body,
    },
    wireBytes: Buffer.byteLength(bodyText),
    wire: { body: prepared.body, endpoint: prepared.url, headers: prepared.headers },
    ...(profile.headers ? { profileHeaders: profile.headers } : {}),
    secrets: () => profileSecrets(profile),
  });

  let response = await fetch(prepared.url, {
    redirect: "error",
    method: "POST",
    headers: prepared.headers,
    body: bodyText,
    signal: params.signal,
  });

  // Gemini-3 self-heal: when the upstream rejects the request over a
  // thoughtSignature (corrupted/missing — see isThoughtSignatureError), retry
  // once with the tool history flattened to text. Without this, the signature
  // error surfaces as a 429 and the generic retry loop re-issues the SAME bad
  // request up to 10× (the "Rate limit" retry storm the user saw).
  if (prepared.provider === "google" && !response.ok) {
    const errText = await response.text().catch(() => "");
    if (isThoughtSignatureError(errText)) {
      writeStreamDebug("gemini_signature_recovery", { status: response.status });
      flattenGeminiToolHistory(prepared.body);
      response = await fetch(prepared.url, {
        redirect: "error",
        method: "POST",
        headers: prepared.headers,
        body: JSON.stringify(prepared.body),
        signal: params.signal,
      });
    } else {
      // Unrelated failure — surface it through the normal APIError path.
      let parsed: Record<string, unknown> | undefined;
      try {
        parsed = errText ? (JSON.parse(errText) as Record<string, unknown>) : undefined;
      } catch {
        /* keep raw text */
      }
      throw APIError.generate(response.status, parsed, errText || response.statusText, response.headers);
    }
  }

  if (!response.ok || !response.body) {
    let bodyText = "";
    try {
      bodyText = chatError(await response.text(), replayed);
    } catch {
      /* ignore */
    }
    let parsedBody: Record<string, unknown> | undefined;
    try {
      parsedBody = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : undefined;
    } catch {
      /* keep raw text */
    }
    // Reuse the Anthropic SDK's APIError so the existing classify/retry logic
    // (429/5xx retryable, 401/404 deterministic, etc.) works unchanged.
    throw APIError.generate(response.status, parsedBody, bodyText || response.statusText, response.headers);
  }

  // Guard: a 200 that is NOT an SSE stream is almost always a misrouted request
  // — e.g. an OpenAI-compatible gateway whose baseURL is missing its "/v1" path
  // returns the gateway's HTML homepage with a 200. The SSE parser would then
  // silently yield nothing, producing empty output and zero usage with no error.
  // Surface it loudly with an actionable hint instead.
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("event-stream")) {
    let bodyText = "";
    try {
      bodyText = chatError(await response.text(), replayed);
    } catch {
      /* ignore */
    }
    const snippet = bodyText.replace(/\s+/g, " ").trim().slice(0, 160);
    const hint =
      profile.protocol === "gemini"
        ? 'the Gemini baseURL usually ends in "/v1beta"'
        : 'OpenAI-compatible baseURLs usually end in "/v1"';
    // Status 400 → classified as a deterministic "invalid_request" (not retried),
    // so the user sees the message once instead of after pointless retries.
    throw APIError.generate(
      400,
      undefined,
      `Expected a streaming response from ${prepared.url} but received "${
        contentType || "an unknown content type"
      }". This usually means the model's baseURL is wrong — ${hint}.${snippet ? ` Response began: ${snippet}` : ""}`,
      response.headers,
    );
  }

  // Gemini gets a dedicated assembler that preserves thoughtSignature (which
  // llm-bridge's parser discards) — see assembleGemini / parseGeminiNative.
  if (prepared.provider === "google") {
    return yield* assembleGemini(response.body, trace);
  }

  // Responses API gets a dedicated assembler too — llm-bridge's parser has no
  // case for the reasoning-summary event stream (see openaiResponsesNative.ts
  // for why), so `/think` would otherwise have zero visible effect.
  if (prepared.provider === "openai-responses") {
    return yield* assembleOpenAIResponses(response.body, trace);
  }

  const parse = parserFor(prepared.provider);
  const observed =
    prepared.provider === "openai" ? observeOpenAIChatStream(response.body, (text) => chatError(text, replayed)) : null;

  // Accumulators — mirror streaming.ts so the assembled message is identical.
  const contentBlocks: ContentBlock[] = [];
  const toolInputJsonById = new Map<string, string>();
  const toolBlockById = new Map<string, ToolUseBlock>();
  let currentText: TextBlock | null = null;
  let currentThinking: ThinkingBlock | null = null;
  let messageId = "";
  let rawStopReason: string | undefined;
  const usage: Usage = { input_tokens: 0, output_tokens: 0 };

  for await (const event of parse(observed?.stream ?? response.body)) {
    writeStreamDebug("provider_event", event);
    trace?.streamEvent(event);
    switch (event.type) {
      case "message_start": {
        messageId = event.id;
        yield { type: "message_start", messageId };
        break;
      }
      case "content_delta": {
        if (event.delta.text) {
          if (!currentText) {
            currentText = { type: "text", text: "" };
            contentBlocks.push(currentText);
            currentThinking = null;
          }
          currentText.text += event.delta.text;
          yield { type: "text", text: event.delta.text };
        }
        if (event.delta.thinking) {
          if (!currentThinking) {
            currentThinking = { type: "thinking", thinking: "" };
            contentBlocks.push(currentThinking);
            currentText = null;
            yield { type: "thinking_start" };
          }
          const chunk = event.delta.thinking;
          currentThinking.thinking += chunk;
          yield { type: "thinking_delta", thinking: chunk };
        }
        break;
      }
      case "tool_call_start": {
        if (currentThinking) {
          yield {
            type: "thinking_done",
            thinking: currentThinking.thinking,
            signature: currentThinking.signature,
          };
        }
        currentText = null;
        currentThinking = null;
        const block: ToolUseBlock = {
          type: "tool_use",
          id: event.tool_call.id,
          name: event.tool_call.name,
          input: {},
        };
        contentBlocks.push(block);
        toolBlockById.set(event.tool_call.id, block);
        toolInputJsonById.set(event.tool_call.id, "");
        yield { type: "tool_use_start", id: event.tool_call.id, name: event.tool_call.name };
        break;
      }
      case "tool_call_delta": {
        const prev = toolInputJsonById.get(event.tool_call.id) ?? "";
        toolInputJsonById.set(event.tool_call.id, prev + event.tool_call.arguments_delta);
        yield {
          type: "tool_use_input",
          id: event.tool_call.id,
          partial_json: event.tool_call.arguments_delta,
        };
        break;
      }
      case "tool_call_end": {
        finalizeToolInput(toolBlockById.get(event.tool_call.id), toolInputJsonById.get(event.tool_call.id));
        break;
      }
      case "message_end": {
        if (currentThinking) {
          yield {
            type: "thinking_done",
            thinking: currentThinking.thinking,
            signature: currentThinking.signature,
          };
          currentThinking = null;
        }
        rawStopReason = event.stop_reason;
        if (event.usage) {
          if (typeof event.usage.input_tokens === "number") {
            usage.input_tokens = event.usage.input_tokens;
          }
          if (typeof event.usage.output_tokens === "number") {
            usage.output_tokens = event.usage.output_tokens;
          }
        }
        break;
      }
      case "error": {
        throw new Error(event.error.message || "Provider stream error");
      }
    }
  }

  if (observed) requireStreamEnd(observed.complete());

  // Authoritative finalize: some providers/parsers don't emit `tool_call_end`,
  // so parse every tool block's accumulated argument JSON here regardless.
  for (const [id, block] of toolBlockById) {
    finalizeToolInput(block, toolInputJsonById.get(id));
  }

  const hasToolUse = contentBlocks.some((b) => b.type === "tool_use");
  const stopReason = normalizeStopReason(rawStopReason, hasToolUse);
  applyCachedPromptTokens(usage, observed?.cachedTokens());
  const continuation = observed?.continuation();
  if (
    prepared.chatOrigin &&
    continuation !== undefined &&
    contentBlocks.length &&
    (stopReason === "tool_use" || stopReason === "end_turn" || stopReason === "completed")
  ) {
    rememberChatContinuation(contentBlocks, prepared.chatOrigin, continuation);
  }

  yield { type: "message_done", stopReason, usage };

  writeStreamDebug("provider_assembled", {
    protocol: profile.protocol,
    stopReason,
    blockCount: contentBlocks.length,
  });

  return {
    assistantMessage: { role: "assistant", content: contentBlocks },
    usage,
    stopReason,
  };
}

/**
 * Drain a provider stream into a single non-streaming result. Used by the
 * `createMessage` fast path (compaction summaries, classifier) when the active
 * profile is non-Anthropic.
 */
export async function collectViaProvider(
  profile: ModelProfile,
  params: ProviderRequestParams,
  trace?: RequestTrace,
): Promise<{ content: ContentBlock[]; usage: Usage; stopReason: string }> {
  const gen = streamViaProvider(profile, params, trace);
  let next = await gen.next();
  while (!next.done) {
    next = await gen.next();
  }
  const result = next.value;
  return {
    content: result.assistantMessage.content as ContentBlock[],
    usage: result.usage,
    stopReason: result.stopReason,
  };
}
