import type { SubAgentProgress, ToolRenderMetadata } from "../../../shared/agent";
import { t, tc } from "../../../shared/i18n";
import { relativeTo } from "../../lib/format";
import type { DiffLine, ToolCall, ToolName, ToolStatus } from "../viewModel";

/** What is known about one tool call, from the committed messages and the live events. */
export interface ToolFacts {
  render?: ToolRenderMetadata;
  id: string;
  name: string;
  /** Missing while the call is still streaming. */
  input?: Record<string, unknown>;
  result?: { text: string; isError: boolean; image?: boolean };
  /** No result yet and the turn is still running. */
  running: boolean;
  startedAt?: number;
  completedAt?: number;
  /** Live output of a running shell command. */
  liveOutput?: string;
  /** Progress of a sub-agent the call started. */
  subagent?: SubAgentProgress;
  cwd?: string;
}

/** Longest output kept for a card; the model already has the full text. */
const OUTPUT_LIMIT = 20_000;
const DIFF_LIMIT = 400;

const str = (value: unknown) => (typeof value === "string" ? value : "");

function relative(path: string, cwd?: string): string {
  return (cwd && relativeTo(path, cwd)) || path;
}

const clip = (text: string) => (text.length > OUTPUT_LIMIT ? `${text.slice(0, OUTPUT_LIMIT)}\n…` : text);

function lines(text: string): string[] {
  return text.length === 0 ? [] : text.replace(/\n$/, "").split("\n");
}

/** How many lines Grep matched, and in how many files: its output is `path:line:text`, or `line:text` for one file. */
export function grepSummary(result: string): string {
  if (/^No matches found/.test(result)) return t("没有匹配");
  const hits = lines(result).filter((line) => /^(?:.*?:)?\d+:/.test(line));
  if (hits.length === 0) return t("没有匹配");
  const files = new Set(hits.map((line) => /^(.*?):\d+:/.exec(line)?.[1] ?? ""));
  return files.size > 1 ? t("{files} 个文件 {count} 处", { files: files.size, count: hits.length }) : t("{count} 处匹配", { count: hits.length });
}

/** Diff of one replacement: shared leading and trailing lines become context. */
export function replacementDiff(before: string, after: string, firstLine = 1): { lines: DiffLine[]; added: number; removed: number } {
  const a = lines(before);
  const b = lines(after);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const out: DiffLine[] = [];
  let oldNo = firstLine;
  let newNo = firstLine;
  for (const text of a.slice(0, head)) out.push({ type: "ctx", text, oldNo: oldNo++, newNo: newNo++ });
  const removed = a.slice(head, a.length - tail);
  const added = b.slice(head, b.length - tail);
  for (const text of removed) out.push({ type: "del", text, oldNo: oldNo++ });
  for (const text of added) out.push({ type: "add", text, newNo: newNo++ });
  for (const text of a.slice(a.length - tail)) out.push({ type: "ctx", text, oldNo: oldNo++, newNo: newNo++ });
  return { lines: out.slice(0, DIFF_LIMIT), added: added.length, removed: removed.length };
}

function editDiff(name: string, input: Record<string, unknown>) {
  if (name === "Write") {
    const content = lines(str(input.content));
    return {
      lines: content.slice(0, DIFF_LIMIT).map((text, i): DiffLine => ({ type: "add", text, newNo: i + 1 })),
      added: content.length,
      removed: 0,
    };
  }
  const edits = name === "MultiEdit" && Array.isArray(input.edits) ? (input.edits as Record<string, unknown>[]) : [input];
  const all: DiffLine[] = [];
  let added = 0;
  let removed = 0;
  for (const edit of edits) {
    // While the input streams, a replacement shows once its new text has started.
    if (typeof edit.new_string !== "string") continue;
    const diff = replacementDiff(str(edit.old_string), edit.new_string);
    if (edits.length > 1) all.push({ type: "hunk", text: "@@" });
    // Where the replacement sits in the file is unknown here, so its numbers start at 1.
    all.push(...diff.lines.map((line): DiffLine => ({ ...line, local: true })));
    added += diff.added;
    removed += diff.removed;
  }
  return { lines: all.slice(0, DIFF_LIMIT), added, removed };
}

function status(facts: ToolFacts): ToolStatus {
  if (facts.result) {
    if (!facts.result.isError) return "success";
    return facts.result.text.startsWith("Permission denied") ? "denied" : "error";
  }
  return facts.running ? "running" : "interrupted";
}

/** The first input value that describes the call, for tools without their own card. */
function describe(input: Record<string, unknown>, cwd?: string): string {
  for (const key of ["file_path", "path", "notebook_path", "command", "pattern", "url", "query", "description", "skill", "prompt"]) {
    const value = str(input[key]);
    if (value) return key.endsWith("path") ? relative(value, cwd) : value.replace(/\s+/g, " ");
  }
  return "";
}

function card(name: string): { name: ToolName; label?: string; server?: string } {
  if (name.startsWith("mcp__")) {
    const [, server = "", ...tool] = name.split("__");
    return { name: "mcp", label: tool.join("__") || name, server };
  }
  switch (name) {
    case "Read":
    case "Write":
    case "Edit":
    case "Bash":
    case "Grep":
    case "Glob":
    case "WebFetch":
    case "WebSearch":
    case "TodoWrite":
      return { name };
    case "MultiEdit":
      return { name: "Edit" };
    case "PowerShell":
      return { name: "Bash" };
    case "Agent":
    case "Task":
      return { name: "Task" };
    default:
      return { name: "other", label: name };
  }
}

/**
 * The shell tools answer the model with a header (command, sandbox, exit
 * code) and STDOUT/STDERR sections; the card shows the sections and the exit
 * code when it is not 0.
 */
function shellOutput(result: string, card: ToolCall): string {
  const exit = /^Exit code: (-?\d+)$/m.exec(result)?.[1];
  if (exit === undefined) return result;
  if (exit !== "0") card.summary = tc("退出码 {code}", "summary", { code: exit });
  const section = (label: string) => new RegExp(`(?:^|\\n)${label}:\\n([\\s\\S]*?)(?=\\n(?:STDOUT|STDERR):\\n|$)`).exec(result)?.[1] ?? "";
  return [section("STDOUT"), section("STDERR")].filter(Boolean).join("\n").replace(/\n+$/, "");
}

/** A failed command can write a path to stdout before explaining the failure on stderr. */
export function failureSummary(tool: Pick<ToolCall, "name" | "output" | "rawOutput">): string | undefined {
  const raw = tool.name === "Bash" ? tool.rawOutput : undefined;
  const stderr = raw?.split(/\r?\nSTDERR:\r?\n/, 2)[1];
  const text = stderr?.trim() || tool.output;
  if (!text) return undefined;
  const sample = text.length <= OUTPUT_LIMIT ? text : `${text.slice(0, OUTPUT_LIMIT / 2)}\n${text.slice(-OUTPUT_LIMIT / 2)}`;
  const candidates = sample
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !/^(?:Sandbox events \(|Full sandbox log:|<\/?sandbox_violations>)/.test(line));
  // Prefer a crash over its preceding warnings, and the exception over the stack frames.
  return (
    candidates.find((line) => /\bfatal\b/i.test(line)) ??
    candidates.find((line) => /^[\w.]*(?:Error|Exception):/.test(line)) ??
    candidates.find(
      (line) =>
        !/\bwarning\b/i.test(line) &&
        /\b(?:\w*Error|Exception|ENOENT|EACCES|EPERM)\b|permission denied|operation not permitted|cannot be opened|failed to|not found/i.test(line),
    ) ??
    candidates.find((line) => !/^(?:at |node:internal|file:\/\/|Traceback |\^|Sandbox events|Full sandbox log)|\bwarning\b/i.test(line)) ??
    candidates[0]
  )?.slice(0, 300);
}

export function taskAction(name: string, status: unknown) {
  if (name === "TaskCreate") return t("创建任务");
  if (name === "TaskList" || name === "TaskGet") return t("查看任务");
  if (name === "TaskUpdate") {
    if (status === "in_progress") return t("开始任务");
    if (status === "completed") return t("完成任务");
    return t("更新任务");
  }
}

/** Fold what is known about a call into the card the conversation shows. */
export function toolCall(facts: ToolFacts): ToolCall {
  let input = facts.input ?? {};
  let selected = card(facts.name);
  let diffName = facts.name;
  if (facts.render) {
    const render = facts.render;
    const summary = render.summaryKey ? input[render.summaryKey] : undefined;
    let view: ToolName;
    let key: string | undefined;
    switch (render.kind) {
      case "terminal":
        view = "Bash";
        key = "command";
        break;
      case "diff":
        view = facts.name === "Write" || "content" in input ? "Write" : "Edit";
        diffName = view === "Write" ? "Write" : "edits" in input ? "MultiEdit" : "Edit";
        key = "file_path";
        break;
      case "read":
        view = facts.name === "ReadMcpResource" || facts.name === "LSP" ? "other" : "Read";
        key = "file_path";
        break;
      case "search":
        view = facts.name === "Glob" ? "Glob" : facts.name === "ToolSearch" ? "other" : "Grep";
        key = "pattern";
        break;
      case "web":
        view = facts.name === "WebSearch" || render.summaryKey === "query" ? "WebSearch" : "WebFetch";
        key = view === "WebSearch" ? "query" : "url";
        break;
      case "subagent":
        view = "Task";
        key = "description";
        break;
      case "generic":
        view = facts.name === "TodoWrite" ? "TodoWrite" : facts.name.startsWith("mcp__") ? "mcp" : "other";
        break;
      default:
        view = "other";
    }
    if (key && summary !== undefined) input = { ...input, [key]: summary };
    if (selected.name !== view) {
      selected = { name: view, label: facts.name, ...(selected.server ? { server: selected.server } : {}) };
    }
  }
  const { name, label, server } = selected;
  const out: ToolCall = {
    id: facts.id,
    name,
    ...(label ? { label } : {}),
    ...(server ? { server } : {}),
    status: status(facts),
    target: "",
    startedAt: facts.startedAt ?? 0,
    ...(facts.startedAt && facts.completedAt ? { durationMs: facts.completedAt - facts.startedAt } : {}),
  };
  const result = facts.result?.text;
  if (["Read", "Grep", "Glob", "WebFetch", "WebSearch", "Bash"].includes(name)) {
    // Descriptions may change on a retry. A different folder, range or option is a different operation.
    const args = Object.keys(input)
      .filter((key) => key !== "description")
      .sort()
      .map((key) => [key, input[key]]);
    out.retryKey = JSON.stringify([facts.name, args]);
  }

  switch (name) {
    case "Read": {
      out.target = relative(str(input.file_path), facts.cwd);
      if (result !== undefined && !facts.result?.isError) {
        // Read numbers each line ("  12\tcode"); notes the tool appends are not file lines.
        const all = lines(result);
        const numbered = all.filter((line) => /^\s*\d+\t/.test(line)).length;
        out.summary = facts.result?.image ? t("图片") : t("{count} 行", { count: numbered || all.length });
      }
      break;
    }
    case "Write":
    case "Edit": {
      out.target = relative(str(input.file_path), facts.cwd);
      if (facts.input) {
        const diff = editDiff(diffName, input);
        out.diff = diff.lines;
        out.added = diff.added;
        out.removed = diff.removed;
      }
      if (facts.name === "Write" && result !== undefined && /^Created file:/.test(result)) out.created = true;
      break;
    }
    case "Bash":
      out.target = str(input.command);
      break;
    case "Grep":
      out.target = str(input.pattern);
      if (result !== undefined && !facts.result?.isError) out.summary = grepSummary(result);
      break;
    case "Glob": {
      out.target = str(input.pattern);
      if (result !== undefined && !facts.result?.isError && !/^No files found/.test(result)) out.summary = t("{count} 个文件", { count: lines(result).length });
      break;
    }
    case "WebFetch":
      out.target = str(input.url);
      break;
    case "WebSearch":
      out.target = str(input.query);
      break;
    case "TodoWrite":
      out.target = Array.isArray(input.todos) ? t("{count} 项待办", { count: input.todos.length }) : t("待办清单");
      break;
    case "Task": {
      const progress = facts.subagent;
      out.target = str(input.description) || progress?.description || str(input.prompt).slice(0, 80);
      out.agent = {
        type: progress?.teammateName || str(input.subagent_type) || progress?.agentType || "general-purpose",
        steps: [],
        ...(progress ? { toolUses: progress.toolUseCount } : {}),
        ...(progress?.lastToolName ? { lastTool: progress.lastToolName } : {}),
        ...(progress?.totalTokens ? { tokens: progress.totalTokens } : {}),
        ...(result !== undefined && !facts.result?.isError ? { result } : {}),
      };
      return out;
    }
    default:
      if (name === "other") {
        const action = taskAction(facts.name, input.status);
        if (action) {
          out.action = action;
          out.target = str(input.subject) || (input.taskId ? `#${str(input.taskId)}` : "");
          break;
        }
      }
      out.target =
        facts.render?.summaryKey && typeof input[facts.render.summaryKey] === "string" ? str(input[facts.render.summaryKey]) : describe(input, facts.cwd);
  }

  const output = facts.liveOutput ?? (name === "Bash" && result !== undefined ? shellOutput(result, out) : result);
  if (output && name !== "Write" && name !== "Edit") out.output = clip(output);
  else if (output && facts.result?.isError) out.output = clip(output);
  if (result && result !== out.output) out.rawOutput = result;
  return out;
}
