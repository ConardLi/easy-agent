/**
 * Shared, side-effect-free helpers used by more than one provider translator.
 *
 * Kept in their own module so the per-provider translation modules
 * (openaiTranslate / geminiTranslate) and the streaming orchestrator
 * (providerStream.ts) can all depend on them without importing one another.
 */

import { APIConnectionError } from "@anthropic-ai/sdk";
import type { Usage } from "../../../types/message.js";

/**
 * Flatten a tool result (string | content-block array | object) to text.
 * Image blocks collapse to a `[image]` marker: neither the OpenAI `tool`
 * role nor the Gemini `functionResponse` part can carry image bytes, so a
 * tool that returns an image degrades gracefully on those providers (the
 * Anthropic path keeps the real image — see the native pass-through).
 */
export function resultToString(result: unknown): string {
  if (result == null) return "";
  if (typeof result === "string") return result;
  if (Array.isArray(result)) {
    return result
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          const obj = part as { type?: string; text?: unknown };
          if (typeof obj.text === "string") return obj.text;
          if (obj.type === "image") return "[image]";
        }
        return JSON.stringify(part);
      })
      .join("\n");
  }
  return JSON.stringify(result);
}

/**
 * OpenAI and Gemini count cache hits inside the prompt total
 * (`cached_tokens`, `cachedContentTokenCount`); Anthropic reports them next
 * to an uncached `input_tokens`. Move the cached share into
 * `cache_read_input_tokens` so every protocol reports usage the same way.
 * Totals and context-window accounting are unchanged.
 */
export function applyCachedPromptTokens(usage: Usage, cachedTokens: number | undefined): void {
  if (typeof cachedTokens !== "number" || !Number.isFinite(cachedTokens) || cachedTokens <= 0) return;
  const cached = Math.min(Math.floor(cachedTokens), usage.input_tokens);
  if (cached <= 0) return;
  usage.input_tokens -= cached;
  usage.cache_read_input_tokens = cached;
}

/**
 * Observe Chat SSE before translation. The parser treats any usage as the
 * end of a reply, even when more text, an error or a finish reason follows.
 * Deliver the latest counters once, at the actual end of the stream.
 */
export function observeOpenAIChatStream(
  body: ReadableStream<Uint8Array>,
  sanitizeError?: (text: string) => string,
): {
  stream: ReadableStream<Uint8Array>;
  cachedTokens: () => number | undefined;
  complete: () => boolean;
  continuation: () => string | undefined;
} {
  const decoder = new TextDecoder();
  let pending = "";
  let cached: number | undefined;
  let complete = false;
  // Only accept the dedicated replay field on the primary Chat choice. Do
  // not guess from visible text, reasoning summaries or another protocol.
  let continuation: string | undefined;
  let invalid = false;
  const encoder = new TextEncoder();
  let usage: { prompt_tokens?: number; completion_tokens?: number } | undefined;
  let usageTail = false;
  let done = false;
  function emitUsage(): string {
    if (!usage) return "";
    const frame = `data: ${JSON.stringify({ choices: [], usage })}\n\n`;
    usage = undefined;
    return frame;
  }
  const scan = (frame: string): string => {
    const data = frame
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .join("\n");
    if (!data) return "";
    if (data === "[DONE]") {
      done = complete = true;
      return emitUsage() + "data: [DONE]";
    }
    usageTail = false;
    if (!complete && !/"(?:finish_reason|usage|error|reasoning_content)"/.test(data)) return frame;
    let payload: {
      error?: { message?: string };
      choices?: { index?: number; finish_reason?: string | null; delta?: { reasoning_content?: unknown } }[];
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        prompt_tokens_details?: { cached_tokens?: unknown };
        prompt_cache_hit_tokens?: unknown;
      };
    };
    try {
      payload = JSON.parse(data);
    } catch {
      // A partial trailer can be a provider error. Do not turn a broken
      // final frame into success just because earlier counters arrived.
      if (complete) requireStreamEnd(false);
      invalid = true;
      return frame;
    }
    if (payload?.error) {
      const message = payload.error.message || "Provider stream error";
      throw new Error(sanitizeError?.(message) ?? message);
    }
    const first = payload?.choices?.[0];
    const part = first?.delta?.reasoning_content;
    if (payload?.choices && (payload.choices.length > 1 || (first?.index ?? 0) !== 0)) invalid = true;
    if (!invalid && part != null) {
      // Drop the entire field on malformed or oversized input. A partial
      // replay is not a valid continuation.
      if (typeof part !== "string" || (continuation?.length ?? 0) + part.length > 2 ** 20) invalid = true;
      else continuation = (continuation ?? "") + part;
    }
    if (first?.finish_reason) complete = true;
    if (!payload?.usage) return frame;
    const value = payload.usage.prompt_tokens_details?.cached_tokens ?? payload.usage.prompt_cache_hit_tokens;
    cached = typeof value === "number" ? value : undefined;
    usage = { prompt_tokens: payload.usage.prompt_tokens, completion_tokens: payload.usage.completion_tokens };
    usageTail = !payload.choices?.length;
    delete payload.usage;
    return "data: " + JSON.stringify(payload);
  };

  const reader = body.getReader();
  let closed = false;
  let trailerBudget = 250;
  function cancel(reason?: unknown) {
    if (closed) return;
    closed = true;
    const released = reader.cancel(reason);
    reader.releaseLock();
    return released;
  }

  // Some servers leave the socket open after a definitive finish and usage.
  // Bound only time spent awaiting the wire. A slow consumer must never cause
  // a queued error to be dropped, nor may a timer write to a cancelled stream.
  async function read() {
    if (!complete || !usage) return reader.read();
    if (trailerBudget <= 0) return null;
    const started = performance.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        reader.read(),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), trailerBudget);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      trailerBudget -= performance.now() - started;
    }
  }

  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          while (!closed) {
            const chunk = await read();
            if (closed) return;
            if (!chunk || chunk.done) {
              const last = pending + decoder.decode();
              if (!chunk && last.trim()) requireStreamEnd(false);
              const tail = last.trim() ? scan(last) : "";
              if (usageTail) complete = true;
              controller.enqueue(encoder.encode(tail + "\n\n" + emitUsage()));
              controller.close();
              void cancel()?.catch(() => {});
              return;
            }
            pending += decoder.decode(chunk.value, { stream: true });
            let boundary: RegExpExecArray | null;
            let output = "";
            while (!done && (boundary = /\r?\n\r?\n/.exec(pending))) {
              const frame = scan(pending.slice(0, boundary.index));
              if (frame) output += frame + "\n\n";
              pending = pending.slice(boundary.index + boundary[0].length);
            }
            if (output) controller.enqueue(encoder.encode(output));
            if (done) {
              controller.close();
              void cancel()?.catch(() => {});
            }
            if (output) return;
          }
        } catch (error) {
          controller.error(error);
          void cancel(error)?.catch(() => {});
        }
      },
      cancel,
    },
    { highWaterMark: 0 },
  );
  return {
    stream,
    cachedTokens: () => cached,
    complete: () => complete,
    continuation: () => (invalid ? undefined : continuation),
  };
}

export function requireStreamEnd(complete: boolean): void {
  if (!complete) throw new APIConnectionError({ message: "The response ended before the model finished." });
}

/** Normalize a provider/universal stop reason to the Anthropic vocabulary. */
export function normalizeStopReason(raw: string | undefined, hasToolUse = false): string {
  // Providers disagree on casing — Gemini emits uppercase (STOP, MAX_TOKENS),
  // OpenAI lowercase (stop, length). Fold to lowercase before matching.
  switch (raw?.toLowerCase()) {
    case "max_tokens":
    case "max_output_tokens":
    case "length":
      return "max_tokens";
    case "tool_use":
    case "tool_calls":
      return "tool_use";
    case "stop_sequence":
      return "stop_sequence";
    // Some providers report a normal stop even with complete calls.
    // Only infer tool use on a normal finish, never after truncation.
    case "completed":
      return hasToolUse ? "tool_use" : "completed";
    case "end_turn":
    case "stop":
    case undefined:
    case "":
      return hasToolUse ? "tool_use" : "end_turn";
    default:
      return raw ?? "end_turn";
  }
}
