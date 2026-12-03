import { analyzeBashCommand } from "../tools/bashReadOnlyAnalysis.js";
import { resolveAutoModeDecision } from "./autoMode.js";
import { isAutoModeCircuitBroken, notifyCircuitBreakOnce } from "./autoModeState.js";
import { resolvePlanModeDecision } from "./planMode.js";
import { buildPermissionRequest, buildPermissionRuleHint, summarizePermissionRequest } from "./requestSummary.js";
import {
  extractBashCommand,
  isCoordinationTool,
  isDangerousBashCommand,
  loadPermissionSettings,
  matchesAnyRule,
  matchesPermissionRule,
} from "./rules.js";
import { resolveSandboxAutoAllow } from "./sandboxPolicy.js";
import type { PermissionCheckParams, PermissionResponse } from "./types.js";
import { resolveWebFetchDecision } from "./webFetchPolicy.js";

export type {
  PermissionBehavior,
  PermissionCheckParams,
  PermissionDecision,
  PermissionMode,
  PermissionRequest,
  PermissionResponse,
  PermissionRuleSet,
  PermissionSettings,
} from "./types.js";
export { buildPermissionRuleHint, loadPermissionSettings, matchesPermissionRule, summarizePermissionRequest };

export async function checkPermission(params: PermissionCheckParams): Promise<PermissionResponse> {
  const settings = params.settings ?? (await loadPermissionSettings(params.cwd));
  const mode = params.mode ?? settings.mode;
  const sessionRules = params.sessionRules ?? { allow: [], deny: [] };
  const bashAnalysis = params.tool.name === "Bash" ? analyzeBashCommand(extractBashCommand(params.input)) : undefined;
  const request = buildPermissionRequest(params.tool, params.input, bashAnalysis);

  // WebFetch domain permission runs in all modes, before any read-only
  // fast-path. (Read-only status alone must NOT auto-allow arbitrary domains.)
  if (params.tool.name === "WebFetch") {
    return resolveWebFetchDecision(params, request, settings, sessionRules);
  }

  // Explicit Bash deny rules must win before every read-only fast path,
  // including Plan Mode and Auto Mode.
  if (
    params.tool.name === "Bash" &&
    (matchesAnyRule(sessionRules.deny, "Bash", params.input) || matchesAnyRule(settings.deny, "Bash", params.input))
  ) {
    return { behavior: "deny", reason: "matched deny rule", request };
  }

  // Auto Mode: replace the legacy "allow everything" short-circuit with a
  // real decision pipeline (deny rules → Bash fast-path → AI classifier →
  // degrade to ask). Isolated in its own resolver so the default / plan
  // paths below are byte-for-byte unchanged.
  //
  // If the classifier's circuit breaker has tripped (repeated failures), we
  // skip the classifier entirely and fall through to the default-mode
  // handling below — i.e. behave as manual confirmation — notifying once.
  if (mode === "auto" && !isAutoModeCircuitBroken()) {
    return await resolveAutoModeDecision(params, request, settings, sessionRules, bashAnalysis);
  }
  if (mode === "auto") {
    notifyCircuitBreakOnce();
    // fall through to default-mode handling below
  }

  // Always-allow set — tools whose side effects are confined to Easy Agent's
  // own ~/.easy-agent state directory and never touch the user's workspace.
  // Auto-approved in every mode (including Plan Mode) so the model can plan /
  // coordinate without UI prompts. See COORDINATION_TOOLS for details.
  //
  // Note: TeamDelete additionally cleans up agent-owned git worktrees, but
  // `removeAgentWorktree` refuses to delete dirty ones — so the user's
  // uncommitted work is never destroyed without their consent.
  if (isCoordinationTool(params.tool.name)) {
    return { behavior: "allow", reason: `${params.tool.name} writes coordination-only state`, request };
  }

  if (mode === "plan") {
    return resolvePlanModeDecision(params, request, bashAnalysis);
  }

  // EnterPlanMode always requires user approval
  if (params.tool.name === "EnterPlanMode") {
    return { behavior: "ask", reason: "entering plan mode requires confirmation", request };
  }

  if (params.tool.name === "Bash") {
    if (bashAnalysis?.isReadOnly) {
      return { behavior: "allow", reason: "read-only shell command", request };
    }
  } else if (params.tool.isReadOnly()) {
    return { behavior: "allow", reason: "read-only tool", request };
  }

  if (
    matchesAnyRule(sessionRules.deny, params.tool.name, params.input) ||
    matchesAnyRule(settings.deny, params.tool.name, params.input)
  ) {
    return { behavior: "deny", reason: "matched deny rule", request };
  }

  if (
    matchesAnyRule(sessionRules.allow, params.tool.name, params.input) ||
    matchesAnyRule(settings.allow, params.tool.name, params.input)
  ) {
    return { behavior: "allow", reason: "matched allow rule", request };
  }

  if (params.tool.name === "Bash") {
    const sandboxDecision = await resolveSandboxAutoAllow(params, request, settings, sessionRules);
    if (sandboxDecision) return sandboxDecision;
  }

  if (params.tool.name === "Bash" && isDangerousBashCommand(extractBashCommand(params.input))) {
    return { behavior: "ask", reason: "dangerous shell command requires confirmation", request };
  }

  return { behavior: "ask", reason: "operation requires confirmation", request };
}
