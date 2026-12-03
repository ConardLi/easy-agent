import type { MessageParam } from "@anthropic-ai/sdk/resources/messages.js";
import type { Tool } from "../tools/Tool.js";

export type PermissionBehavior = "allow" | "ask" | "deny";
export type PermissionMode = "default" | "plan" | "auto";
export type PermissionDecision = "allow_once" | "allow_always" | "deny" | "allow_clear_context" | "allow_accept_edits";

export interface PermissionRuleSet {
  allow: string[];
  deny: string[];
}

export interface PermissionSettings extends PermissionRuleSet {
  mode: PermissionMode;
}

export interface PermissionRequest {
  toolName: string;
  input: Record<string, unknown>;
  summary: string;
  risk: string;
  ruleHint: string;
  /** The tool call awaiting the decision, when the request comes from the agentic loop. */
  toolUseId?: string;
}

export interface PermissionResponse {
  behavior: PermissionBehavior;
  reason: string;
  request: PermissionRequest;
}

export interface PermissionCheckParams {
  tool: Tool;
  input: Record<string, unknown>;
  cwd: string;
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
}
