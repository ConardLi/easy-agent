import { createHash } from "node:crypto";
import type { MessageParam } from "@anthropic-ai/sdk/resources/messages.js";
import { defineSessionState } from "../../state/sessionScope.js";
import type { ModelProfile } from "./providers/profile.js";
import { shellRequestView } from "./shellResultHistory.js";

// An assistant response can outlive the runtime and can be replayed alongside
// responses from other models. Keep provenance off the wire and out of SDK
// messages. The agent loop retains the response's content array as history.
const origins = new WeakMap<object, string>();

// Chat continuation data belongs to one live session. A restored message,
// copied transcript, or matching tool id cannot recover a previous response.
const chatHistory = defineSessionState("chatContinuation", () => ({
  entries: new WeakMap<object, { origin: string; data: string }>(),
  disabled: new Set<string>(),
}));

/** Tenant headers can change without the profile or URL changing. This
 * digest stays in memory, unlike the Anthropic transcript identifier. */
export function chatOrigin(profile: ModelProfile, base: string, headers: Record<string, string>): string {
  return createHash("sha256").update(thinkingOrigin(profile, base)).update(JSON.stringify(headers)).digest("hex");
}

// Match a specific rejection of this field, never an unrelated error next
// to an echoed request. A missing field or size limit is not a rejection.
function rejectsChatField(text: string): boolean {
  const unsupported =
    /unsupported|unknown (?:field|parameter)|unrecognized|not (?:allowed|permitted|supported)|extra inputs|extra_forbidden/i;
  const field = /\breasoning_content\b/i;
  try {
    const parsed = JSON.parse(text);
    const error = parsed?.error ?? parsed;
    const detail = parsed?.detail;
    if (Array.isArray(detail))
      return detail.some(
        (d) =>
          Array.isArray(d?.loc) && d.loc.at(-1) === "reasoning_content" && unsupported.test([d.type, d.msg].join(" ")),
      );
    const message = typeof error === "string" ? error : error?.message;
    return (field.test(error?.param) || field.test(message)) && unsupported.test([error?.code, message].join(" "));
  } catch {
    return field.test(text) && unsupported.test(text) && !text.includes("{");
  }
}

/** Gateways can echo rejected messages in a validation error. Remove the
 * input before constructing exceptions, debug events or retry diagnostics. */
export function chatError(text: string, replayed: Set<object>): string {
  if (!replayed.size) return text;
  if (/\breasoning_content\b/i.test(text)) {
    if (rejectsChatField(text)) return "Unsupported field reasoning_content";
    return "The provider rejected a request containing reasoning_content.";
  }
  const history = chatHistory();
  for (const key of replayed) {
    const value = history.entries.get(key)?.data;
    if (value && (text.includes(value) || text.includes(JSON.stringify(value).slice(1, -1))))
      return "The provider rejected the chat request.";
  }
  return text;
}

export function rememberChatContinuation(content: object, origin: string, data: string): void {
  const history = chatHistory();
  if (!history.disabled.has(origin)) history.entries.set(content, { origin, data });
}

/** Attach only to the network copy. The bridge preserves assistant order
 * but may expand a single user message into several tool results. */
export function withChatContinuations(
  body: Record<string, unknown>,
  source: MessageParam[],
  origin: string,
  replayed?: Set<object>,
): Record<string, unknown> {
  const history = chatHistory();
  if (history.disabled.has(origin) || !Array.isArray(body.messages)) return body;
  const assistants = source.filter((message) => message.role === "assistant");
  if (assistants.length !== body.messages.filter((m) => m.role === "assistant").length) return body;
  let index = 0;
  const messages = body.messages.map((message) => {
    if (message.role !== "assistant") return message;
    const content = assistants[index++]!.content;
    if (!Array.isArray(content)) return message;
    const entry = history.entries.get(content);
    if (entry?.origin !== origin) return message;
    replayed?.add(content);
    return { ...message, reasoning_content: entry.data };
  });
  return { ...body, messages };
}

/** Bind to the resolved route, including the profile in case two tenants share a proxy. */
export function thinkingOrigin(profile: ModelProfile, baseURL: string): string {
  return createHash("sha256")
    .update(JSON.stringify([profile.protocol, baseURL, profile.model, profile.id]))
    .digest("hex");
}

function isThinking(block: { type: string }): boolean {
  return block.type === "thinking" || block.type === "redacted_thinking";
}

/** The transcript stores only this digest, beside the message. Old transcripts have none. */
export function rememberThinkingOrigin(content: string | readonly { type: string }[], origin: unknown): void {
  if (
    typeof origin === "string" &&
    /^[a-f0-9]{64}$/.test(origin) &&
    Array.isArray(content) &&
    content.some(isThinking)
  ) {
    origins.set(content, origin);
  }
}

export function savedThinkingOrigin(message: MessageParam): string | undefined {
  return message.role === "assistant" && Array.isArray(message.content) ? origins.get(message.content) : undefined;
}

/** A proxy may change the actual backend of a stable route. Do not replay rejected blocks again. */
export function forgetThinkingOrigins(replayed: Set<object>): void {
  for (const content of replayed) {
    origins.delete(content);
    const history = chatHistory();
    const entry = history.entries.get(content);
    if (entry) {
      history.disabled.add(entry.origin);
      history.entries.delete(content);
    }
  }
}

/**
 * Build a request view without editing the stored history. Never forward an
 * unverified signature, encrypted block, or its reasoning as unsigned text.
 * No origin means the request is not replaying Anthropic thinking.
 */
export function historyForRequest(
  messages: MessageParam[],
  { origin, replayed, gemini }: { origin?: string; replayed?: Set<object>; gemini?: boolean } = {},
): MessageParam[] {
  // Remove orphan responses first so trimming sees the actual final message.
  const history = shellRequestView(messages).filter(
    (m) => m.role !== "assistant" || !Array.isArray(m.content) || !m.content.every(isThinking),
  );
  return history.map((message, index) => {
    if (message.role !== "assistant" || !Array.isArray(message.content)) return message;
    const blocks = message.content;
    const same = origin !== undefined && origins.get(blocks) === origin;
    let end = blocks.length;
    if (index === history.length - 1) {
      while (end && isThinking(blocks[end - 1]!)) end--;
    }
    let content: typeof blocks | undefined;
    for (let i = 0; i < end; i++) {
      const block = blocks[i]!;
      if (isThinking(block)) {
        if (!same) {
          content ??= blocks.slice(0, i);
          continue;
        }
        replayed?.add(blocks);
      } else if (!gemini && block.type === "tool_use" && "thoughtSignature" in block) {
        // Only the Gemini protocol accepts this extension on a function call.
        const { thoughtSignature: _signature, ...call } = block;
        content ??= blocks.slice(0, i);
        content.push(call);
        continue;
      }
      content?.push(block);
    }
    if (!content && end === blocks.length) return message;
    return { ...message, content: content ?? blocks.slice(0, end) };
  });
}
