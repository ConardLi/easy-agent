/**
 * Decision records: why the runtime did what it did besides calling the
 * model. Every decision shares one envelope (id, kind, source, time,
 * session, and the request whose work led to it) and adds the details of its
 * kind. A record at `summary` never holds the text of the conversation, of
 * tool inputs, or of hook output: inputs are described by size, hash, and
 * field names.
 */

import type { PermissionDecision, PermissionMatchedRule } from "../permissions/types.js";

export type DecisionKind = "permission" | "hook" | "compaction" | "model_route" | "tool_search" | "skill" | "subagent";

export const DECISION_KINDS = [
  "permission",
  "hook",
  "compaction",
  "model_route",
  "tool_search",
  "skill",
  "subagent",
] as const satisfies readonly DecisionKind[];

/** A value described without its text. */
export interface InputSummary {
  /** UTF-8 bytes of its JSON. */
  bytes: number;
  /** First 16 hex digits of the SHA-256 of its JSON. */
  hash: string;
  /** For an object: its field names. */
  keys?: string[];
}

export interface PermissionDecisionDetail {
  autoReview?: import("../permissions/autoModeState.js").AutoReviewStatus;
  tool: string;
  mode: string;
  /** What the permission check decided, before a hook or the user changed it. */
  checked: "allow" | "ask" | "deny";
  /** The deciding step and the steps consulted, in order. */
  step?: string;
  path?: string[];
  rule?: PermissionMatchedRule;
  /** `sdk` when an SDK-defined step decided. */
  stepSource?: "sdk";
  /** The boundary that overrode the step's verdict. */
  boundary?: { name: string; overridden: string };
  /** A PreToolUse hook's override of the check. */
  hook?: "allow" | "ask";
  /** For an ask: how it was answered. `auto_deny` when the session cannot ask. */
  answer?: PermissionDecision | "auto_deny";
}

export interface HookDecisionDetail {
  /** `shell` for a settings hook, `sdk` for one given to the runtime. */
  hookType: "shell" | "sdk";
  event: string;
  /** What the event was matched on (a tool name), when it has a matcher. */
  matcher?: string;
  /** For an SDK hook: its id. For a shell hook: the program it runs and the hash of its command. */
  hook: string;
  commandHash?: string;
  exitCode?: number;
  /** What the hook's output did. */
  effects?: {
    permission?: "allow" | "ask" | "deny";
    blocked?: boolean;
    /** UTF-8 bytes of the text it added to the model's context. */
    contextBytes?: number;
    stop?: boolean;
  };
}

export interface CompactionDecisionDetail {
  trigger: string;
  /** The runtime's strategy, when one made the summary; `built-in` otherwise. */
  strategy: string;
  messagesBefore: number;
  messagesAfter?: number;
  /** Estimated tokens of the conversation before, and the threshold that applied. */
  tokensBefore: number;
  threshold: number;
  /** Micro-compaction: the tool results it cleared. */
  clearedResults?: number;
  /** Messages left out of the summary request because it was too long for the model. */
  droppedForSummary?: number;
}

export interface ModelRouteDecisionDetail {
  role: string;
  /** The candidates in the order they are considered, and whether each was set. */
  candidates: Array<{ source: string; set: boolean }>;
  /** Where the model came from. */
  chosen: string;
  /** Profile id; absent for the Agent's main model. */
  model?: string;
}

export interface ToolSearchDecisionDetail {
  mode: "select" | "keyword";
  query: InputSummary & { text?: string };
  /** Deferred tools whose schemas the result loads. */
  loaded: string[];
  /** Names a `select:` query asked for that do not exist. */
  missing?: number;
  deferredTools: number;
  /** MCP servers still connecting when nothing matched. */
  pendingServers?: string[];
}

export interface SkillDecisionDetail {
  skill: string;
  /** `activated`: a conditional skill became visible; `invoked`: its body entered the context. */
  action: "activated" | "invoked";
  /** What caused it: a file path a tool touched, the Skill tool, or a slash command. */
  via: "path" | "tool" | "command";
  /** For an activation: the workspace-relative paths that matched. */
  paths?: string[];
  /** For an invocation: inline or in a forked sub-agent. */
  mode?: "inline" | "fork";
  source?: string;
  body?: InputSummary;
}

export interface SubAgentDecisionDetail {
  /** The name it runs under. */
  name: string;
  /** Where its definition comes from: `built-in`, `user`, `project`, or `plugin` (Markdown), or `harness` (an Agent). */
  source: string;
  file?: string;
  plugin?: string;
  /** The Agent it runs with, after the parent's limits: its name and the hash of its values. */
  harness: { name: string; hash: string };
  /** The parent's Agent. */
  parentHarness: { name: string; hash: string };
  run: "foreground" | "background" | "teammate";
  isolation: "none" | "worktree";
  model: string;
  permissionMode: string;
  maxTurns: number;
  /** The tools it gets, by name. */
  tools: string[];
  /** What it asked for beyond the parent's limits, and what it runs with instead. */
  narrowed: Array<{ key: string; requested: unknown; applied: unknown; reason: string }>;
}

interface DecisionBase {
  decisionId: string;
  /** The component that decided, such as `permissions`, `hooks`, `compaction`, `model.roles`, `tool:ToolSearch`, `skills`. */
  source: string;
  /** ISO 8601. */
  time: string;
  sessionId?: string;
  /** The model request whose work led to the decision, such as the one that made the tool call. */
  parentRequestId?: string;
  turnId?: string;
  agent?: { id: string; type: string };
  toolUseId?: string;
  /** The model request the decision made, when it made one (a compaction summary, a side request). */
  requestId?: string;
  /** The result, by kind: `allow`/`deny`, `success`/`blocking`/…, `compacted`/`failed`, `selected`/`failed`, … */
  outcome: string;
  reason?: string;
  error?: string;
  durationMs?: number;
  /** The tool input or other value the decision was about, without its text. */
  input?: InputSummary;
}

export type DecisionRecord =
  | (DecisionBase & { kind: "permission"; detail: PermissionDecisionDetail })
  | (DecisionBase & { kind: "hook"; detail: HookDecisionDetail })
  | (DecisionBase & { kind: "compaction"; detail: CompactionDecisionDetail })
  | (DecisionBase & { kind: "model_route"; detail: ModelRouteDecisionDetail })
  | (DecisionBase & { kind: "tool_search"; detail: ToolSearchDecisionDetail })
  | (DecisionBase & { kind: "skill"; detail: SkillDecisionDetail })
  | (DecisionBase & { kind: "subagent"; detail: SubAgentDecisionDetail });

/** What a recording site supplies; the envelope is filled in by `recordDecision`. */
export type DecisionFields<K extends DecisionKind = DecisionKind> = Omit<
  Extract<DecisionRecord, { kind: K }>,
  "decisionId" | "time" | "sessionId" | "parentRequestId" | "turnId" | "agent" | "kind"
> &
  Partial<Pick<DecisionBase, "parentRequestId" | "turnId" | "agent">>;
