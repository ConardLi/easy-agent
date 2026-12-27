import type { MessageParam } from "@anthropic-ai/sdk/resources/messages.js";
import type { Tool } from "../tools/Tool.js";

export type PermissionBehavior = "allow" | "ask" | "deny";
export type PermissionMode = "default" | "plan" | "auto" | "yolo";
export interface PermissionScope {
  /** Identity of the effective permissions and sandbox shown in this preview. */
  revision: string;
  workspace: string;
  fileRoots: string[];
  /** This boundary applies to managed shell commands, not to every tool. */
  sandboxEnabled: boolean;
  allowWrite: string[];
  denyWrite: string[];
  denyRead: string[];
  allowedDomains: string[];
  deniedDomains: string[];
  yoloBlockedReason?: string;
}

export interface PermissionGrant {
  id: string;
  toolName: string;
  target: string;
  cwd: string;
}
export type PermissionDecision = "allow_once" | "allow_always" | "deny" | "allow_clear_context" | "allow_accept_edits";

export interface PermissionRuleSet {
  allow: string[];
  deny: string[];
  /** Exact, revocable choices only. Never add them to the string rule list. */
  grants?: import("./sessionGrants.js").SessionGrants;
}

export interface PermissionSettings extends PermissionRuleSet {
  mode: PermissionMode;
}

/** Display-only metadata for a validated connection. Excludes credentials and URL parameters. */
export interface ModelConnectionPreview {
  protocol: string;
  endpoint: string;
  model?: string;
  profileId?: string;
  credential: "none" | "provided" | "provider";
  scope: "user" | "local";
  makeDefault: boolean;
}

export interface PermissionRequest {
  connection?: ModelConnectionPreview;
  sessionGrant?: Omit<PermissionGrant, "id">;
  reason?: string;
  autoReview?: import("./autoModeState.js").AutoReviewStatus;
  toolName: string;
  input: Record<string, unknown>;
  summary: string;
  risk: string;
  ruleHint: string;
  /** The tool call awaiting the decision, when the request comes from the agentic loop. */
  toolUseId?: string;
}

/** Built-in permission steps, in the order `checkPermission` may consult them. */
export type PermissionStepName =
  | "yolo"
  | "resolve-capabilities"
  | "network-domain"
  | "shell-deny-rules"
  | "coordination"
  | "plan-mode"
  | "always-ask"
  | "shell-hard-deny"
  | "read-only"
  | "deny-rules"
  | "allow-rules"
  | "safe-allow-rules"
  | "auto-classifier"
  | "sandbox-auto-allow"
  | "dangerous-shell"
  | "default-ask";

/** A built-in step's name, or the id of a step an SDK caller added. */
export type PermissionStepId = PermissionStepName | (string & {});

/**
 * Limits a permission step an SDK caller added cannot get past: deny rules,
 * Plan Mode, the Auto Mode high-risk command list, tools that always ask, an
 * untrusted workspace, and a request to run outside the sandbox.
 */
export type PermissionBoundaryName =
  | "deny-rules"
  | "plan-mode"
  | "shell-hard-deny"
  | "always-ask"
  | "workspace-trust"
  | "sandbox";

/** Where a matched permission rule came from. */
export type PermissionRuleSource = "session" | "settings";

export interface PermissionMatchedRule {
  rule: string;
  list: "allow" | "deny";
  source: PermissionRuleSource;
}

/** How `checkPermission` reached its decision. */
export interface PermissionResolution {
  /** Step that produced the decision. */
  step: PermissionStepId;
  /** Steps that applied to the call, in evaluation order, ending with `step`. */
  path: PermissionStepId[];
  /** Rule that produced the decision, when one did. */
  rule?: PermissionMatchedRule;
  /** `sdk` when `step` is a step an SDK caller added. */
  source?: "sdk";
  /** The boundary that overrode what that step returned, when one did. */
  boundary?: { name: PermissionBoundaryName; overridden: PermissionBehavior };
}

export interface PermissionResponse {
  behavior: PermissionBehavior;
  reason: string;
  request: PermissionRequest;
  /** Set by `checkPermission`; additive detail that never changes `behavior`. */
  resolution?: PermissionResolution;
}

export interface PermissionCheckParams {
  tool: Tool;
  input: Record<string, unknown>;
  cwd: string;
  /** The shell's remembered directory after earlier cd calls. */
  shellCwd?: string;
  mode?: PermissionMode;
  sessionRules?: PermissionRuleSet;
  settings?: PermissionSettings;
  /**
   * Conversation transcript before the proposed action. Threaded through so
   * the Auto Mode AI classifier can infer user intent. Optional; the
   * rule engine ignores it and only the auto-mode branch reads it.
   */
  messages?: MessageParam[];
  /**
   * Active model handle. Threaded through so the Auto Mode AI classifier uses
   * the user's selected profile instead of defaulting to an Anthropic model
   * (which would fail auth for non-Anthropic-only setups).
   */
  model?: string;
  /** Aborted when the turn is interrupted; stops a classifier request in flight. */
  signal?: AbortSignal;
  /** Session and tool call the check is for; given to permission steps an SDK caller added. */
  sessionId?: string;
  toolUseId?: string;
}
