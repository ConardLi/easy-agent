/**
 * A short title for a session, written by the model after its first substantive turn.
 *
 * The request uses the Agent's background model (`model.roles.background`),
 * else the session's model, and is recorded in the session's trace with the
 * purpose `title`. A failed or empty answer gives no title, so the session
 * keeps showing its first prompt.
 */

import type { MessageParam } from "@anthropic-ai/sdk/resources/messages.js";
import { createMessage } from "../services/api/streaming.js";
import { resolveSideRequestModel } from "../services/api/roleModel.js";
import { markMessageSource } from "../core/messageSources.js";
import { visiblePromptText } from "./storage.js";

const MAX_PROMPT_CHARS = 2_000;
const MAX_REPLY_CHARS = 1_000;
const MAX_TITLE_CHARS = 60;
const TITLE_MAX_TOKENS = 64;

const INSTRUCTIONS =
  "Write a title for the conversation below so it can be found again in a list of sessions. " +
  "Use at most eight words, in the language the user wrote in. Name the task, not the tone. " +
  "Reply with the title alone: no quotes, no trailing punctuation, no explanation.";

// Only defer a whole greeting. A request introduced by a greeting is still a task.
const GREETING =
  /^(?:你好(?:呀|啊|哇|哦|吗)?|您好|在吗|早(?:上好|安)?|上午好|中午好|下午好|晚上好|嗨|哈[啰喽罗]|hi(?: there)?|hello(?: there)?|hey(?: there)?|good (?:morning|afternoon|evening)|👋\uFE0F?)(?:[\s,，.!！?？。~～…]|👋\uFE0F?)*$/iu;

/** The first substantive prompt and the last answer that followed it. */
export function titleSourceOf(messages: readonly MessageParam[]): { prompt: string; reply: string } | null {
  let prompt: string | null = null;
  let first = 0;
  for (; first < messages.length; first++) {
    const text = visiblePromptText(messages[first]!);
    if (!text || /^\/[a-z][\w-]*(?:\s|$)/i.test(text) || GREETING.test(text)) continue;
    prompt = text;
    break;
  }
  if (!prompt) return null;
  let reply = "";
  for (let i = messages.length - 1; i > first && !reply; i--) {
    const message = messages[i]!;
    if (message.role !== "assistant") continue;
    reply =
      typeof message.content === "string"
        ? message.content
        : message.content
            .flatMap((block) => (block.type === "text" ? [block.text] : []))
            .join("\n")
            .trim();
  }
  return { prompt, reply };
}

/** One line, without wrapping quotes or end punctuation, at most `MAX_TITLE_CHARS`. */
export function cleanTitle(raw: string): string {
  const line =
    raw
      .split("\n")
      .map((part) => part.trim())
      .find(Boolean) ?? "";
  const unquoted = line
    .replace(/^(?:title|标题)\s*[:：]\s*/i, "")
    .replace(/^["'“”‘’「」『』《》`*#\s]+|["'“”‘’「」『』《》`*\s]+$/g, "")
    .replace(/[。．.!！?？,，;；:：、]+$/u, "")
    .replace(/\s+/g, " ")
    .trim();
  const chars = [...unquoted];
  return chars.length > MAX_TITLE_CHARS ? `${chars.slice(0, MAX_TITLE_CHARS - 1).join("")}…` : unquoted;
}

/**
 * Ask the background model for a title. Returns `null` when the conversation
 * has no prompt to name or the model gave nothing usable; request failures
 * are thrown for the caller to log.
 */
export async function generateSessionTitle(params: {
  messages: readonly MessageParam[];
  model: string | undefined;
  cwd: string;
  signal: AbortSignal;
}): Promise<string | null> {
  const source = titleSourceOf(params.messages);
  if (!source) return null;
  const target = await resolveSideRequestModel("background", params.model, params.cwd);
  const conversation =
    `<user>\n${source.prompt.slice(0, MAX_PROMPT_CHARS)}\n</user>` +
    (source.reply ? `\n<assistant>\n${source.reply.slice(0, MAX_REPLY_CHARS)}\n</assistant>` : "");
  const response = await createMessage({
    model: target.model,
    ...(target.profile ? { profile: target.profile } : {}),
    maxTokens: TITLE_MAX_TOKENS,
    system: INSTRUCTIONS,
    messages: [markMessageSource({ role: "user", content: conversation }, "title_input")],
    querySource: "background",
    signal: params.signal,
    trace: { purpose: "title", role: target.role, requestId: target.requestId },
  });
  const text = response.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
  return cleanTitle(text) || null;
}
