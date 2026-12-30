import { createHash } from "node:crypto";
import type { MessageParam } from "@anthropic-ai/sdk/resources/messages.js";
import type { ModelProfile } from "./providers/profile.js";
import { shellRequestView } from "./shellResultHistory.js";

// An assistant response can outlive the runtime and can be replayed alongside
// responses from other models. Keep provenance off the wire and out of SDK
// messages. The agent loop retains the response's content array as history.
const origins = new WeakMap<object, string>();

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
  for (const content of replayed) origins.delete(content);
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
