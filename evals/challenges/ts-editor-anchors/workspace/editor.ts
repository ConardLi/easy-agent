type Edit = { from: number; to: number; text: string };
type Anchor = { pos: number; bias: "left" | "right" };

export function applyBatch(source: string, edits: readonly Edit[], anchors: readonly Anchor[]) {
  let text = source;
  for (const e of edits) text = text.slice(0, e.from) + e.text + text.slice(e.to);
  return { text, positions: anchors.map(a => a.pos) };
}
