import type { ImageInput, MessageParam, SubAgentProgress, ToolRenderMetadata } from "../../../shared/agent";
import { t } from "../../../shared/i18n";
import { type ToolFacts, toolCall } from "../tools";
import type { Block } from "../viewModel";

/** Context the Agent adds to the conversation on its own; the person never typed it. */
const HIDDEN_PREFIXES = [
  "[session-start]",
  "[plan_mode_attachment]",
  "[plan_mode_exit]",
  "[ultrathink]",
  "[plan-reminder]",
  "[context_update]",
  "[task-notification]",
  "[skill_invocation:",
  "[command_invocation:",
  "[CompactBoundary]",
  "This session is being continued from a previous conversation",
];

/** Tools whose call is shown by the request card it raises (question, plan approval) or by a notice. */
export const CARDLESS_TOOLS = new Set(["AskUserQuestion", "ExitPlanMode", "EnterPlanMode"]);

/** What the live events know about a tool call beyond the committed messages. */
export interface ToolLive {
  render?: ToolRenderMetadata;
  name: string;
  startedAt?: number;
  completedAt?: number;
  input?: Record<string, unknown>;
  /** The input JSON the model has written so far, before the call is committed. */
  inputJson?: string;
  result?: { text: string; isError: boolean };
  liveOutput?: string;
  subagent?: SubAgentProgress;
}

type ContentBlock = { type: string; [key: string]: unknown };

function contentBlocks(message: MessageParam): ContentBlock[] {
  const content = message.content as unknown;
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? (content as ContentBlock[]) : [];
}

export function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return (content as ContentBlock[])
    .filter((block) => block.type === "text")
    .map((block) => String(block.text ?? ""))
    .join("\n");
}

function compactMarker(message: MessageParam | undefined): boolean {
  return message?.role === "assistant" && typeof message.content === "string" && /^\[CompactBoundary\] type=(auto|manual) messages=\d+\b/.test(message.content);
}

/** Only a generated summary followed by a boundary denotes a compacted snapshot. */
export function compactSummary(messages: readonly MessageParam[]): string | undefined {
  const first = messages[0];
  if (
    first?.role === "user" &&
    typeof first.content === "string" &&
    first.content.startsWith("This session is being continued from a previous conversation") &&
    compactMarker(messages[1])
  )
    return first.content;
}

/** The text a person typed, or null for context the Agent added. */
export function visibleUserText(raw: string): string | null {
  const text = raw.trimStart();
  if (!text || HIDDEN_PREFIXES.some((prefix) => text.startsWith(prefix))) return null;
  // A skill or prompt command shows as what was typed: `/name args`.
  const name = /<command-name>([^<]*)<\/command-name>/.exec(text)?.[1];
  if (name) {
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1];
    return args ? `${name} ${args}` : name;
  }
  return text.replace(/^\[user-context\][\s\S]*?\n\n/, "").trim() || null;
}

/**
 * A prompt as it can be sent again: the typed text without the `[Image #N]`
 * markers the Agent adds for attached images, and those images.
 */
export function promptOf(message: MessageParam | undefined): { text: string; images: ImageInput[] } {
  if (message?.role !== "user") return { text: "", images: [] };
  const texts: string[] = [];
  const images: ImageInput[] = [];
  for (const block of contentBlocks(message)) {
    if (block.type === "text") {
      const text = visibleUserText(String(block.text ?? ""));
      if (text) texts.push(text);
    } else if (block.type === "image") {
      const source = block.source as { type?: string; media_type?: string; data?: string } | undefined;
      if (source?.type === "base64" && source.media_type && source.data) images.push({ data: source.data, mimeType: source.media_type });
    }
  }
  // The SDK appends one chip per pasted image on its own line. Keep
  // literal mentions in a caption and placeholders without image bytes.
  if (!images.length) return { text: texts.join("\n\n"), images };
  const lines = texts.join("\n\n").split("\n");
  for (let i = 0; i < images.length && /^\[Image #\d+\]$/.test(lines.at(-1) ?? ""); i++) lines.pop();
  return { text: lines.join("\n").trim(), images };
}

/** Saved summaries flatten caption and image markers onto a single line. */
export function promptTitle(prompt: string | undefined) {
  if (!prompt) return "";
  return prompt.replace(/(?:^|\s)(?:\[Image #\d+\]\s*)+$/, "").trim() || t("图片");
}

/** Results of every tool call in the conversation, by tool_use id. */
function toolResults(messages: readonly MessageParam[]) {
  const results = new Map<string, NonNullable<ToolFacts["result"]>>();
  for (const message of messages) {
    if (message.role !== "user") continue;
    for (const block of contentBlocks(message)) {
      if (block.type === "tool_result") {
        const image = Array.isArray(block.content) && block.content.some((item) => item?.type === "image");
        results.set(String(block.tool_use_id), { text: resultText(block.content), isError: block.is_error === true, image });
      }
    }
  }
  return results;
}

/** Key for remembering how long a thinking block took; committed messages do not carry it. */
export const thinkingKey = (text: string) => `${text.length}:${text.slice(0, 80)}`;

export interface ProjectOptions {
  toolDisplay?: Record<string, ToolRenderMetadata>;
  tools: Record<string, ToolLive>;
  /** A turn is running, so calls without a result are still in progress. */
  busy: boolean;
  cwd?: string;
  thinkingMs?: Record<string, number>;
}

/** A block and the index of the message it came from. */
export interface Projected {
  at: number;
  block: Block;
}

/** Blocks for the committed conversation, in order. Block ids stay stable as messages are appended. */
export function projectMessages(messages: readonly MessageParam[], { tools, busy, cwd, thinkingMs, toolDisplay }: ProjectOptions): Projected[] {
  const results = toolResults(messages);
  const out: Projected[] = [];
  messages.forEach((message, mi) => {
    if (message.role === "user") {
      const { text, images } = promptOf(message);
      const attachments = images.map((image, index) => ({
        id: `m${mi}.image${index}`,
        kind: "image" as const,
        name: t("图片"),
        dataUrl: `data:${image.mimeType};base64,${image.data}`,
      }));
      if (text || attachments.length > 0)
        out.push({
          at: mi,
          block: { kind: "user", id: `m${mi}`, messageIndex: mi, text, ...(attachments.length ? { attachments } : {}) },
        });
      return;
    }
    // A stored compact boundary is an SDK message, never assistant prose.
    if (compactMarker(message)) {
      out.push({ at: mi, block: { kind: "notice", id: `m${mi}.compact`, tone: "info", icon: "compact", text: t("上下文已压缩") } });
      return;
    }
    const content = contentBlocks(message);
    for (const [bi, block] of content.entries()) {
      if (block.type === "redacted_thinking") {
        out.push({ at: mi, block: { kind: "thinking", id: `m${mi}.${bi}`, text: "", redacted: true } });
      } else if (block.type === "thinking" && String(block.thinking ?? "").trim()) {
        const text = String(block.thinking);
        const durationMs = thinkingMs?.[thinkingKey(text)];
        out.push({ at: mi, block: { kind: "thinking", id: `m${mi}.${bi}`, text, ...(durationMs !== undefined ? { durationMs } : {}) } });
      } else if (block.type === "text" && String(block.text ?? "").trim()) {
        out.push({ at: mi, block: { kind: "assistant", id: `m${mi}.${bi}`, text: String(block.text) } });
      } else if (block.type === "tool_use") {
        const id = String(block.id);
        // A call that failed before raising its card (bad input, wrong mode) would otherwise leave no trace.
        if (CARDLESS_TOOLS.has(String(block.name)) && !(results.get(id) ?? tools[id]?.result)?.isError) continue;
        const live = tools[id];
        const facts: ToolFacts = {
          id,
          name: String(block.name),
          render: live?.render ?? toolDisplay?.[String(block.name)],
          input: (block.input as Record<string, unknown>) ?? live?.input ?? {},
          running: busy,
          ...(cwd ? { cwd } : {}),
        };
        const result = results.get(id) ?? live?.result;
        if (result) facts.result = result;
        if (live?.startedAt) facts.startedAt = live.startedAt;
        if (live?.completedAt) facts.completedAt = live.completedAt;
        if (live?.liveOutput && !result) facts.liveOutput = live.liveOutput;
        if (live?.subagent) facts.subagent = live.subagent;
        out.push({ at: mi, block: { kind: "tool", id, tool: toolCall(facts) } });
      }
    }
  });
  return out;
}
