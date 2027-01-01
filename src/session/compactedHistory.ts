import { isDeepStrictEqual } from "node:util";
import type { MessageParam } from "@anthropic-ai/sdk/resources/messages.js";
import type { TranscriptEntry } from "./storage.js";

type SavedMessage = Extract<TranscriptEntry, { type: "message" }>;

function summaryOf(segment: SavedMessage[]): string | undefined {
  const first = segment[0]?.message;
  const marker = segment[1]?.message;
  if (
    first?.role === "user" &&
    typeof first.content === "string" &&
    first.content.startsWith("This session is being continued from a previous conversation") &&
    marker?.role === "assistant" &&
    typeof marker.content === "string" &&
    /^\[CompactBoundary\] type=(auto|manual) messages=\d+\b/.test(marker.content)
  )
    return first.content;
}

/** A compaction snapshot can repeat recent messages before the next new turn.
 * Turn IDs alone aren't unique. Only remove a complete suffix at this boundary. */
function retainedCount(previous: SavedMessage[], next: SavedMessage[], summary: string): number {
  if (!summary.endsWith("Recent messages are preserved verbatim.")) return 0;
  const matches = (a: SavedMessage, b: SavedMessage) =>
    (!a.messageId || !b.messageId || a.messageId === b.messageId) &&
    a.role === b.role &&
    isDeepStrictEqual(a.message.content, b.message.content);
  for (let count = Math.min(previous.length, next.length - 2); count > 0; count--) {
    const start = previous.length - count;
    let i = 0;
    while (i < count && matches(previous[start + i]!, next[2 + i]!)) i++;
    if (i === count) return count;
  }
  return 0;
}

/** Preserve attachments the person sent. Tool cards only need the media kind,
 * and no client needs opaque reasoning payloads to display a past turn. */
function forDisplay({ message }: SavedMessage): MessageParam {
  if (typeof message.content === "string") return message;
  return {
    role: message.role,
    content: message.content.map((block) => {
      if (block.type === "redacted_thinking") return { ...block, data: "" };
      if (block.type === "thinking") return { ...block, signature: "" };
      if (block.type !== "tool_result" || !Array.isArray(block.content)) return block;
      return {
        ...block,
        content: block.content.map((item) => {
          if (item.type === "image" && item.source.type === "base64")
            return { ...item, source: { ...item.source, data: "" } };
          if (item.type === "document" && item.source.type === "base64")
            return { ...item, source: { ...item.source, data: "" } };
          return item;
        }),
      };
    }),
  };
}

/** Reconstruct display history only. A rewind replaces the current segment,
 * a clear discards the preceding history, and a full compaction preserves it.
 * Finish each segment before applying the next rewrite, so a rewind cannot
 * bring back a turn which was retained and then removed. */
export function compactedHistory(entries: readonly TranscriptEntry[]) {
  const segments: MessageParam[][] = [];
  let previous: SavedMessage[] | undefined;
  let current: SavedMessage[] = [];
  const finish = () => {
    if (!previous) return;
    const summary = summaryOf(current);
    // Older transcripts also use an unqualified boundary for a clear or rewind.
    // Only a recognizable summary + marker authorizes restoring the previous part.
    if (summary === undefined) {
      segments.length = 0;
      return;
    }
    const end = previous.length - retainedCount(previous, current, summary);
    if (end) segments.push(previous.slice(0, end).map(forDisplay));
  };
  for (const entry of entries) {
    if (entry.type === "message") current.push(entry);
    if (entry.type !== "compaction") continue;
    finish();
    if (entry.reason === "clear") segments.length = 0;
    previous = entry.reason ? undefined : current;
    current = [];
  }
  finish();
  return segments;
}
