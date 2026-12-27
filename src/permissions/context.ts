import { analyzeBashCommand, type BashReadOnlyAnalysis } from "../tools/bashReadOnlyAnalysis.js";
import {
  extractToolPermissionTargets,
  resolveToolMetadata,
  type ResolvedToolCapabilities,
  type ResolvedToolMetadata,
  type ToolPermissionTargets,
} from "../tools/capabilities.js";
import type { Tool } from "../tools/Tool.js";
import { buildPermissionRequest } from "./requestSummary.js";
import { findFirstMatchingRule, permissionRuleTargetFor, type PermissionRuleTarget } from "./rules.js";
import type {
  PermissionBehavior,
  PermissionBoundaryName,
  PermissionCheckParams,
  PermissionMatchedRule,
  PermissionMode,
  PermissionRequest,
  PermissionRuleSet,
  PermissionSettings,
} from "./types.js";

/** A shell command the permission layer can parse (the tool declares POSIX command syntax). */
export interface PermissionShellCommand {
  readonly command: string;
  readonly analysis: BashReadOnlyAnalysis;
}

/** Everything a permission step reads about one tool call. */
export interface PermissionContext {
  readonly params: PermissionCheckParams;
  readonly tool: Tool;
  readonly input: Record<string, unknown>;
  readonly mode: PermissionMode;
  readonly settings: PermissionSettings;
  readonly sessionRules: PermissionRuleSet;
  readonly metadata: ResolvedToolMetadata;
  readonly capabilities: ResolvedToolCapabilities;
  readonly targets: ToolPermissionTargets;
  readonly ruleTarget: PermissionRuleTarget;
  readonly shell?: PermissionShellCommand;
  /**
   * The tool reports itself read-only and its declaration does not contradict
   * that. A tool without a declaration keeps its own `isReadOnly()` answer; a
   * declaration that is present but invalid or contradictory never counts.
   */
  readonly readOnlyTool: boolean;
  readonly request: PermissionRequest;
}

/** What a step decides; a step that has nothing to say returns `undefined`. */
export interface PermissionStepOutcome {
  behavior: PermissionBehavior;
  reason: string;
  rule?: PermissionMatchedRule;
  /** Set when a boundary overrode what a step an SDK caller added returned. */
  boundary?: { name: PermissionBoundaryName; overridden: PermissionBehavior };
}

export function buildPermissionContext(
  params: PermissionCheckParams,
  settings: PermissionSettings,
  mode: PermissionMode,
): PermissionContext {
  const { tool, input } = params;
  const metadata = resolveToolMetadata(tool);
  const capabilities = metadata.capabilities;
  const targets = extractToolPermissionTargets(metadata, input);
  const ruleTarget = permissionRuleTargetFor(metadata, input);
  const shell =
    ruleTarget.kind === "command"
      ? { command: ruleTarget.command, analysis: analyzeBashCommand(ruleTarget.command) }
      : undefined;
  const declarationRejected = metadata.conservativeFallback && tool.capabilities !== undefined;
  const readOnlyTool = !declarationRejected && tool.isReadOnly();
  const request = buildPermissionRequest({ toolName: tool.name, input, capabilities, ruleTarget, shell, readOnlyTool });
  if (tool.permissionPreview) {
    const preview = tool.permissionPreview(input, params.cwd);
    request.summary = preview.summary;
    if (preview.connection) request.connection = preview.connection;
  }
  return {
    params,
    tool,
    input,
    mode,
    settings,
    sessionRules: params.sessionRules ?? { allow: [], deny: [] },
    metadata,
    capabilities,
    targets,
    ruleTarget,
    ...(shell ? { shell } : {}),
    readOnlyTool,
    request,
  };
}

/** First rule of `list` matching the call: session rules before settings rules. */
export function findPermissionRule(
  context: PermissionContext,
  list: "allow" | "deny",
  rules: { session: string[]; settings: string[] } = {
    session: context.sessionRules[list],
    settings: context.settings[list],
  },
): PermissionMatchedRule | undefined {
  for (const source of ["session", "settings"] as const) {
    const rule = findFirstMatchingRule(rules[source], context.tool.name, context.input, context.ruleTarget);
    if (rule !== undefined) return { rule, list, source };
  }
  return undefined;
}
