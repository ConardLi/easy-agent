import { setToolStatus } from "../state/toolStatusStore.js";
import { classifyAutoModeAction } from "./autoClassifier.js";
import {
  getAutoReviewStatus,
  reviewGeneration,
  isCurrentReview,
  recordClassifierFailure,
  recordClassifierSuccess,
} from "./autoModeState.js";
import { findPermissionRule, type PermissionContext, type PermissionStepOutcome } from "./context.js";
import { stripDangerousAllowRules } from "./dangerousPatterns.js";
import { isHardDeniedBashCommand } from "./rules.js";

/** Allow rules Auto Mode honors for this call: the dangerous ones are left out. */
function safeAllowRules(context: PermissionContext): { session: string[]; settings: string[] } {
  const shellTools = context.shell ? [context.tool.name] : [];
  return {
    session: stripDangerousAllowRules(context.sessionRules.allow, shellTools),
    settings: stripDangerousAllowRules(context.settings.allow, shellTools),
  };
}

export function resolveShellHardDeny(context: PermissionContext): PermissionStepOutcome | undefined {
  if (context.shell && isHardDeniedBashCommand(context.shell.command)) {
    return { behavior: "deny", reason: `high-risk shell command blocked in ${context.mode} mode` };
  }
  return undefined;
}

// Honor explicit allow rules — but NOT dangerous ones (interpreters, bare
// Bash, Agent), which would let the agent bypass the classifier. Those are
// stripped here so the action falls through to the classifier instead.
export function resolveSafeAllowRules(context: PermissionContext): PermissionStepOutcome | undefined {
  const rule = findPermissionRule(context, "allow", safeAllowRules(context));
  return rule ? { behavior: "allow", reason: "matched allow rule", rule } : undefined;
}

export async function resolveAutoClassifierDecision(context: PermissionContext): Promise<PermissionStepOutcome> {
  const { params, settings, sessionRules } = context;
  const safeAllow = safeAllowRules(context);

  const generation = reviewGeneration(params.model);
  const review = getAutoReviewStatus();
  if (review.status === "off")
    return { behavior: "ask", reason: "Auto Mode classifier is off for this Agent — manual review" };
  if (review.status === "paused")
    return { behavior: "ask", reason: `Automatic review paused — manual review (${review.message})` };

  if (params.toolUseId) setToolStatus(params.toolUseId, "classifier");
  const verdict = await classifyAutoModeAction({
    messages: params.messages ?? [],
    toolName: params.tool.name,
    toolInput: params.input,
    allowRules: [...safeAllow.session, ...safeAllow.settings],
    denyRules: [...sessionRules.deny, ...settings.deny],
    model: params.model,
    cwd: params.cwd,
    ...(params.signal ? { signal: params.signal } : {}),
  });

  if (params.signal?.aborted) {
    return { behavior: "deny", reason: "the turn was interrupted before the classifier decided" };
  }
  if (!isCurrentReview(generation)) {
    return { behavior: "ask", reason: "Automatic review changed during the request — manual review" };
  }
  if (verdict.unavailable) {
    recordClassifierFailure(verdict.failure);
    return {
      behavior: "ask",
      reason: `classifier unavailable — manual review (${verdict.reason})`,
    };
  }
  recordClassifierSuccess();
  if (verdict.decision === "allow") return { behavior: "allow", reason: `auto-approved: ${verdict.reason}` };
  return { behavior: verdict.decision, reason: verdict.reason };
}
