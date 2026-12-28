/** Spread each arrival over a short interval. Overlapping batches add their
 * rates together, so a packet can't force the previous one to finish early
 * or push its deadline back. Only the live preview uses this schedule. */
export const BURST_MS = 200;
const MIN_FRAME_MS = 15;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Don't introduce a flash of bare punctuation when a short formatted
 * phrase or heading marker already arrived in one piece. */
function completeMarker(text: string, start: number, end: number) {
  const line = text.lastIndexOf("\n", end - 1) + 1;
  if (line >= start && end <= line + 7 && text[line] === "#") {
    const heading = /^#{1,6} [^\s]/u.exec(text.slice(line, line + 10));
    if (heading) end = Math.max(end, line + heading[0].length);
  }
  const tail = text.slice(start, end + 12);
  for (const match of tail.matchAll(/\*\*[^*\n]{1,8}\*\*|(?<!`)`[^`\n]{1,8}`(?!`)/gu)) {
    const at = start + match.index;
    if (at < end && end < at + match[0].length) return at + match[0].length;
  }
  return end;
}

export class TextPacer {
  private bursts: { at: number; size: number; duration: number }[] = [];
  private received = 0;
  private visible = 0;
  private last = -Infinity;

  reveal(text: string, now: number, blockStart = 0, instant = false): number {
    const added = text.length - this.received;
    this.received = text.length;
    const backlog = text.length - this.visible;
    // Skip extra parses on deep backlogs and very long indivisible blocks.
    if (instant || backlog > 768 || text.length - blockStart > 4096 || (backlog <= 2 && !this.bursts.length)) {
      this.bursts = [];
      this.last = now;
      this.visible = text.length;
      return this.visible;
    }
    if (added > 0) this.bursts.push({ at: now, size: added, duration: Math.min(BURST_MS, added * 32) });
    if (now - this.last < MIN_FRAME_MS) return this.visible;

    let pending = 0;
    for (const { at, size, duration } of this.bursts) {
      pending += size * Math.max(0, 1 - (now - at + MIN_FRAME_MS) / duration);
    }
    const end = text.length - Math.floor(pending);
    if (end <= this.visible) return this.visible;
    this.last = now;
    const next = completeMarker(text, this.visible, end);
    const last = graphemes.segment(text.slice(this.visible)).containing(next - this.visible - 1)!;
    this.visible += last.index + last.segment.length;
    this.bursts = this.visible === text.length ? [] : this.bursts.filter((batch) => now - batch.at < batch.duration);
    return this.visible;
  }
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
