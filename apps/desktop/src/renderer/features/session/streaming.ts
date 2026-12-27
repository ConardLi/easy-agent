/** The most recent burst should be fully visible within a few frames, even
 * when generation pauses. The committed reply never goes through this clock. */
export const BURST_MS = 90;
const MIN_FRAME_MS = 15;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Advance proportionally to the time left, without cutting a composed
 * character in two. An isolated small delta needs no smoothing. */
export function revealEnd(text: string, start: number, elapsed: number, remaining: number, blockStart = 0): number {
  if (elapsed >= remaining) return text.length;
  // Do not pay for extra parses on high refresh rate screens, deep backlogs
  // or long indivisible blocks (for example an open code fence).
  if (elapsed < MIN_FRAME_MS) return start;
  const backlog = text.length - start;
  if (backlog <= 2 || backlog > 768 || text.length - blockStart > 4096) return text.length;
  const count = Math.max(1, Math.ceil((backlog * elapsed) / remaining));
  const last = graphemes.segment(text.slice(start)).containing(count - 1)!;
  return start + last.index + last.segment.length;
}

export interface MarkdownTree {
  children: { type: string; position?: { start: { offset?: number }; end: { offset?: number } } }[];
}

/** Only freeze a prefix the GFM parser already recognized as separate
 * top-level blocks. A blank line inside a list or a code fence is not a
 * boundary. Leave the line currently being typed open to reinterpretation. */
export function stableEnd(text: string, tree: MarkdownTree): number {
  for (let i = tree.children.length - 1; i > 0; i--) {
    const start = tree.children[i]!.position?.start.offset;
    const previous = tree.children[i - 1]!.position?.end.offset;
    if (start === undefined || previous === undefined) continue;
    if (start < 384) break;
    // After indented code, a paragraph starting with "2." can turn into
    // an ordered list if the parser sees it at the start of a document.
    if (tree.children[i - 1]!.type === "code" && tree.children[i]!.type === "paragraph") continue;
    if (text.indexOf("\n", start) < 0 || !/\n[ \t]*\r?\n/.test(text.slice(previous, start))) continue;
    return text.lastIndexOf("\n", start - 1) + 1;
  }
  return 0;
}
