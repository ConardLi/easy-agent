import { harnessSetting } from "../harness/active.js";
import { classifyAutoModeAction } from "./autoClassifier.js";
import {
  recordClassifierDenial,
  recordClassifierFailure,
  recordClassifierSuccess,
  shouldFallbackToPrompting,
} from "./autoModeState.js";
import { findPermissionRule, type PermissionContext, type PermissionStepOutcome } from "./context.js";
import { stripDangerousAllowRules } from "./dangerousPatterns.js";
import { isHardDeniedBashCommand } from "./rules.js";

/**
 * Auto Mode decision pipeline. Reached only when `mode === "auto"`. The
 * steps run in the order listed in `steps.ts`; the ones specific to Auto
 * Mode live here.
 *
 * Order is deliberate and security-first:
 *   1. Coordination-only tools        → allow (never classified)
 *   2. EnterPlanMode                   → ask  (a mode switch is a conscious choice)
 *   3. Explicit deny rules             → deny (always win, before any allow)
 *   4. Bash hard-deny blacklist        → deny (never-safe; saves a classifier call)
 *   5. Read-only fast-path             → allow (saves a classifier call)
 *   6. Explicit allow rules            → allow
 *   7. AI classifier                   → allow / (block → deny) / (unavailable → ask);
 *      ask without calling it when the Agent turns `features.autoModeClassifier` off
 *
 * The classifier never auto-allows on uncertainty: an unavailable verdict
 * falls back to the normal confirmation UI and feeds the failure circuit
 * breaker. Consecutive blocks are tracked as well; once the threshold is
 * reached, further blocks degrade to `ask` so the human decides instead.
 */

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
    return { behavior: "deny", reason: "high-risk shell command blocked in auto mode" };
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

  if (!harnessSetting<boolean>("features.autoModeClassifier")) {
    return { behavior: "ask", reason: "Auto Mode classifier is off for this Agent — manual review" };
  }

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

  // The turn was interrupted while the classifier ran: refuse the call
  // without asking, and do not count it as a classifier failure.
  if (verdict.unavailable && params.signal?.aborted) {
    return { behavior: "deny", reason: "the turn was interrupted before the classifier decided" };
  }

  // Classifier unavailable (API/parse failure): never auto-allow on
  // uncertainty. Degrade to manual confirmation and feed the circuit breaker
  // — enough consecutive failures disables the classifier for the session.
  if (verdict.unavailable) {
    recordClassifierFailure();
    return {
      behavior: "ask",
      reason: `classifier unavailable — manual review (${verdict.reason})`,
    };
  }

  if (verdict.shouldBlock) {
    recordClassifierDenial();
    // After enough consecutive blocks, stop silently denying and let the
    // human decide instead (the classifier reason is surfaced in the prompt).
    if (shouldFallbackToPrompting()) {
      return {
        behavior: "ask",
        reason: `classifier blocked repeatedly — please review: ${verdict.reason}`,
      };
    }
    return { behavior: "deny", reason: verdict.reason };
  }

  recordClassifierSuccess();
  return { behavior: "allow", reason: `auto-approved: ${verdict.reason}` };
}
