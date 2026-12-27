import type { Block, ToolCall, ToolName } from "../../agent/viewModel";

export type Item = { key: string; kind: "block"; block: Block } | { key: string; kind: "group"; tools: ToolCall[] };

export const isExploreTool = (name: ToolName): boolean => ["Read", "Grep", "Glob", "WebFetch", "WebSearch"].includes(name);

function purpose(tool: ToolCall) {
  return tool.name === "Bash" ? "command" : isExploreTool(tool.name) ? "explore" : null;
}

/** Keep errors on the surface unless the exact same operation succeeded in this run.
 * Neither a different command nor an unrelated later turn establishes recovery. */
function appendRun(run: ToolCall[], push: (item: Item) => void) {
  const resolved = new Set<string>();
  const visible = new Set<ToolCall>();
  for (let i = run.length - 1; i >= 0; i--) {
    const tool = run[i]!;
    const key = tool.retryKey ?? JSON.stringify([tool.name, tool.label, tool.target]);
    if (tool.status === "success") resolved.add(key);
    else if (!tool.target || !resolved.has(key)) {
      visible.add(tool);
      resolved.clear();
    }
  }

  const single = (tool: ToolCall) => push({ key: tool.id, kind: "block", block: { kind: "tool", id: tool.id, tool } });
  let group: ToolCall[] = [];
  const flush = () => {
    if (group.length === 1) single(group[0]!);
    else if (group.length) push({ key: group[0]!.id, kind: "group", tools: group });
    group = [];
  };
  for (const tool of run) {
    if (visible.has(tool)) {
      flush();
      single(tool);
    } else group.push(tool);
  }
  flush();
}

/** Runs stop at changes of purpose, active calls, unanswered requests and user turns.
 * Reusing the first tool ID keeps the virtual row stable as a run grows. */
export function toItems(blocks: Block[]): Item[] {
  const items: Item[] = [];
  const seen = new Map<string, number>();
  const push = (item: Item) => {
    const n = seen.get(item.key) ?? 0;
    seen.set(item.key, n + 1);
    items.push(n === 0 ? item : { ...item, key: `${item.key}#${n}` });
  };
  let run: ToolCall[] = [];
  const flush = () => {
    if (run.length) appendRun(run, push);
    run = [];
  };
  for (const b of blocks) {
    if (b.kind === "tool" && purpose(b.tool) && (b.tool.status === "success" || b.tool.status === "error")) {
      if (run.length && purpose(run[0]!) !== purpose(b.tool)) flush();
      run.push(b.tool);
      continue;
    }
    flush();
    push({ key: b.id, kind: "block", block: b });
  }
  flush();
  return items;
}
