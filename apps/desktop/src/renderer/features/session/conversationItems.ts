import type { Block, ToolCall, ToolName } from "../../agent/viewModel";

type Row = { key: string; kind: "block"; block: Block } | { key: string; kind: "group"; tools: ToolCall[] };
export interface Activity {
  key: string;
  kind: "activity";
  entries: (ToolCall | Extract<Block, { kind: "thinking" }>)[];
  commands: number;
  reads: number;
  searches: number;
  failures: number;
  latestFailure?: ToolCall;
}
export type Item = Row | Activity;

export const isExploreTool = (name: ToolName): boolean => ["Read", "Grep", "Glob", "WebFetch", "WebSearch"].includes(name);

function purpose(tool: ToolCall) {
  return tool.name === "Bash" ? "command" : isExploreTool(tool.name) ? "explore" : null;
}

/** Keep errors on the surface unless the exact same operation succeeded in this run.
 * Neither a different command nor an unrelated later turn establishes recovery. */
function appendRun(run: ToolCall[], push: (item: Row) => void) {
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

function completed(tool: ToolCall) {
  return !tool.waitingLabel && (tool.status === "success" || tool.status === "error");
}

const isLocal = (tool: ToolCall) => ["Bash", "Read", "Glob", "Grep"].includes(tool.name);

function localCalls(row: Row | undefined): ToolCall[] | undefined {
  if (!row) return;
  if (row.kind === "group") return row.tools.every(isLocal) ? row.tools : undefined;
  if (row.block.kind === "tool" && completed(row.block.tool) && isLocal(row.block.tool)) return [row.block.tool];
}

/** Preserve short runs and compact same-purpose groups. A longer run that still
 * has many rows or outstanding failures gets a single expandable activity row.
 * Only an empty reasoning placeholder may join the calls, never readable text. */
function compactActivity(rows: Row[]): Item[] {
  const items: Item[] = [];
  let activity: Activity | undefined;
  let start = 0;
  let outstanding = false;
  const flush = (end: number) => {
    if (!activity) return;
    const calls = activity.commands + activity.reads + activity.searches;
    if (calls >= 4 && (end - start >= 3 || outstanding)) {
      items.push(activity);
    } else {
      for (let i = start; i < end; i++) items.push(rows[i]!);
    }
    activity = undefined;
    outstanding = false;
  };
  for (const [i, row] of rows.entries()) {
    const calls = localCalls(row);
    if (calls) {
      if (!activity) {
        start = i;
        activity = { kind: "activity", key: row.key, entries: [], commands: 0, reads: 0, searches: 0, failures: 0 };
      }
      for (const call of calls) {
        activity.entries.push(call);
        if (call.name === "Bash") activity.commands++;
        else if (call.name === "Read") activity.reads++;
        else activity.searches++;
        if (call.status === "error") {
          activity.failures++;
          activity.latestFailure = call;
          if (row.kind === "block") outstanding = true;
        }
      }
      continue;
    }
    if (
      activity &&
      row.kind === "block" &&
      row.block.kind === "thinking" &&
      row.block.redacted &&
      !row.block.streaming &&
      !row.block.text &&
      localCalls(rows[i + 1])
    ) {
      activity.entries.push(row.block);
      continue;
    }
    flush(i);
    items.push(row);
  }
  flush(rows.length);
  return items;
}

/** Reusing the first tool ID keeps the virtual row stable as a run grows. */
export function toItems(blocks: Block[]): Item[] {
  const items: Row[] = [];
  const seen = new Map<string, number>();
  const push = (item: Row) => {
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
    if (b.kind === "tool" && completed(b.tool) && purpose(b.tool)) {
      if (run.length && purpose(run[0]!) !== purpose(b.tool)) flush();
      run.push(b.tool);
      continue;
    }
    flush();
    push({ key: b.id, kind: "block", block: b });
  }
  flush();
  return compactActivity(items);
}
