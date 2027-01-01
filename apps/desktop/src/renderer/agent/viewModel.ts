/**
 * What the conversation components render. The projector folds Agent
 * events into these shapes; components never read Agent events directly.
 * Migrated from the style reference's `lib/types.ts`.
 */

import type { InteractionRequest, InteractionResolution } from "../../shared/agent";

export type PermissionMode = import("../../shared/agent").PermissionMode;
export type StandardMode = Exclude<PermissionMode, "yolo">;
/** "default" leaves reasoning effort to the model. */
export type Effort = "off" | "default" | "low" | "medium" | "high" | "max";
export type SessionStatus = "idle" | "running" | "waiting";

/** Tools with their own card; everything else renders as `other`, with its real name in `label`. */
export type ToolName = "Read" | "Write" | "Edit" | "Bash" | "Grep" | "Glob" | "WebFetch" | "WebSearch" | "Task" | "TodoWrite" | "mcp" | "other";

export type ToolStatus = "running" | "success" | "error" | "denied" | "interrupted";

export interface DiffLine {
  type: "ctx" | "add" | "del" | "hunk";
  text: string;
  oldNo?: number;
  newNo?: number;
  /** The numbers count from the start of an edited snippet, not from the top of the file. */
  local?: boolean;
}

export interface AgentStep {
  label: string;
  done: boolean;
}

export interface ToolCall {
  id: string;
  name: ToolName;
  /** The tool's own name, shown for `other` and MCP tools. */
  label?: string;
  /** Localized action for a known task operation. Keep its tool name for inspection. */
  action?: string;
  status: ToolStatus;
  /** A pending proposal can have an input preview before the tool starts. */
  waitingLabel?: string;
  /** File path, command, pattern, URL, or sub-agent description. */
  target: string;
  /** Compare operations with equal display text, for example a search in two folders. */
  retryKey?: string;
  /** Short result line, e.g. "248 行" or "6 处匹配". */
  summary?: string;
  output?: string;
  /** Unabridged result for an explicitly opened detail view. */
  rawOutput?: string;
  diff?: DiffLine[];
  added?: number;
  removed?: number;
  startedAt: number;
  durationMs?: number;
  /** A Write that created the file rather than replacing it. */
  created?: boolean;
  agent?: { type: string; steps: AgentStep[]; result?: string; tokens?: number; toolUses?: number; lastTool?: string };
  server?: string;
}

export interface Attachment {
  id: string;
  kind: "image" | "file";
  name: string;
  meta?: string;
  /** CSS background for image previews. */
  preview?: string;
  /** Image in a committed message, also used by the full-size viewer. */
  dataUrl?: string;
}

export type NoticeIcon = "compact" | "mode" | "interrupt" | "clear" | "command" | "error" | "model";

/** What a notice offers: a local command, e.g. compacting after the context filled up, or opening the model settings. */
export type NoticeAction = "compact" | "clear" | "models";

export type Block =
  /** `messageIndex` is the prompt's place in the conversation the Agent holds; absent once cleared or compacted away. */
  | { kind: "user"; id: string; text: string; attachments?: Attachment[]; at?: number; messageIndex?: number }
  | { kind: "assistant"; id: string; text: string; streaming?: boolean }
  | { kind: "thinking"; id: string; text: string; streaming?: boolean; durationMs?: number; redacted?: boolean }
  | { kind: "tool"; id: string; tool: ToolCall }
  /** A request the Agent raised: pending until `resolution` says how it ended. */
  | { kind: "request"; id: string; request: InteractionRequest; resolution?: InteractionResolution }
  | {
      kind: "notice";
      id: string;
      tone: "info" | "success" | "warning" | "danger";
      icon: NoticeIcon;
      text: string;
      detail?: string;
      actions?: NoticeAction[];
      /** Retry history. Consecutive attempts share one warning card. */
      retry?: boolean;
    };

/** A file this session changed, for the Changes panel. */
export interface FileChange {
  path: string;
  kind: "modified" | "added" | "deleted";
  added: number;
  removed: number;
  diff: DiffLine[];
}
