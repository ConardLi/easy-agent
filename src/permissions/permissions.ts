import { buildPermissionContext, type PermissionContext } from "./context.js";
import {
  buildFallbackPermissionRequest,
  buildPermissionRuleHint,
  summarizePermissionRequest,
} from "./requestSummary.js";
import { deniedFileRule, loadPermissionSettings, matchesPermissionRule } from "./rules.js";
import { unsafeDirectoryCleanup, UNSAFE_DIRECTORY_CLEANUP } from "../tools/shellCleanup.js";
import { logWarn } from "../utils/log.js";
import { denyRuleFor } from "./customSteps.js";
import { sessionGrantFor } from "./sessionGrants.js";
import { yoloRestriction } from "./scope.js";
import { permissionStepOrder, permissionStepsFor, type PermissionStep } from "./steps.js";
import type { PermissionCheckParams, PermissionResponse, PermissionStepId } from "./types.js";

export type {
  PermissionBehavior,
  PermissionCheckParams,
  PermissionDecision,
  PermissionMatchedRule,
  PermissionMode,
  PermissionRequest,
  PermissionResolution,
  PermissionResponse,
  PermissionRuleSet,
  PermissionRuleSource,
  PermissionSettings,
  PermissionBoundaryName,
  PermissionStepId,
  PermissionStepName,
} from "./types.js";
export {
  buildPermissionRuleHint,
  loadPermissionSettings,
  matchesPermissionRule,
  permissionStepOrder,
  summarizePermissionRequest,
};

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Run `steps` in order until one decides. A step that throws denies the
 * call: a failed check never lets the call through or on to a later step.
 */
async function runPermissionSteps(
  steps: readonly PermissionStep[],
  context: PermissionContext,
  path: PermissionStepId[],
): Promise<PermissionResponse | undefined> {
  for (const step of steps) {
    try {
      if (step.applies && !step.applies(context)) continue;
      path.push(step.name);
      if (
        !step.source &&
        (step.name === "allow-rules" || step.name === "safe-allow-rules" || step.name === "network-domain")
      ) {
        const candidate = context.request.sessionGrant;
        const grantId = candidate && context.sessionRules.grants?.matchingId(candidate);
        if (grantId && !denyRuleFor(context)) {
          return {
            behavior: "allow",
            reason: "matched exact session grant",
            request: context.request,
            resolution: {
              step: step.name,
              path: [...path],
              rule: { source: "session", list: "allow", rule: "grant:" + grantId },
            },
          };
        }
      }
      const outcome = await step.run(context);
      if (!outcome) continue;
      return {
        behavior: outcome.behavior,
        reason: outcome.reason,
        request: context.request,
        resolution: {
          step: step.name,
          path: [...path],
          ...(outcome.rule ? { rule: outcome.rule } : {}),
          ...(step.source ? { source: step.source } : {}),
          ...(outcome.boundary ? { boundary: outcome.boundary } : {}),
        },
      };
    } catch (error) {
      if (path.at(-1) !== step.name) path.push(step.name);
      const reason = `permission step "${step.name}" failed: ${errorMessage(error)}`;
      if (step.source) logWarn(`[permissions] ${reason}; the call is denied.`);
      return {
        behavior: "deny",
        reason,
        request: context.request,
        resolution: { step: step.name, path: [...path], ...(step.source ? { source: step.source } : {}) },
      };
    }
  }
  return undefined;
}

/**
 * Decide whether a tool call may run. The decision comes from named steps
 * (`steps.ts`) that read the tool's declared capabilities instead of its
 * name, so a tool with the same capabilities gets the same boundaries under
 * any name. `resolution` reports which step decided, the steps consulted, and
 * the matched rule.
 */
export async function checkPermission(params: PermissionCheckParams): Promise<PermissionResponse> {
  const settings = params.settings ?? (await loadPermissionSettings(params.cwd));
  const mode = params.mode ?? settings.mode;
  const path: PermissionStepId[] = [];

  let context: PermissionContext;
  try {
    context = buildPermissionContext(params, settings, mode);
  } catch (error) {
    return {
      behavior: "deny",
      reason: `could not resolve the capabilities of ${params.tool.name}: ${errorMessage(error)}`,
      request: buildFallbackPermissionRequest(params.tool.name, params.input),
      resolution: { step: "resolve-capabilities", path: ["resolve-capabilities"] },
    };
  }

  if (context.shell && unsafeDirectoryCleanup(context.shell.command)) {
    return {
      behavior: "deny",
      reason: UNSAFE_DIRECTORY_CLEANUP,
      request: context.request,
      resolution: { step: "shell-hard-deny", path: ["shell-hard-deny"] },
    };
  }
  const deniedFile = await deniedFileRule(context);
  if (deniedFile)
    return {
      behavior: "deny",
      reason: "matched file deny rule",
      request: context.request,
      resolution: { step: "deny-rules", path: ["deny-rules"], rule: deniedFile },
    };
  if (mode === "yolo") {
    const reason = await yoloRestriction(context).catch(() => "Cannot verify YOLO execution boundaries.");
    if (reason)
      return { behavior: "deny", reason, request: context.request, resolution: { step: "yolo", path: ["yolo"] } };
  }
  const candidate = await sessionGrantFor(context);
  if (candidate) context.request.sessionGrant = candidate;
  const steps = permissionStepsFor(mode);
  const gated = await runPermissionSteps(steps.gate, context, path);

  // A failed reviewer must not switch to the default rule set: Auto's
  // high-risk denies and restricted allow rules still apply while paused.
  const decided = gated ?? (await runPermissionSteps(steps.mode, context, path));
  // Explicit prohibitions also outrank read-only, preapproved domains, and
  // commands with several statements or leading environment assignments.
  const denied = denyRuleFor(context);
  if (denied && decided?.behavior !== "deny") {
    return {
      behavior: "deny",
      reason: "matched deny rule",
      request: context.request,
      resolution: { step: "deny-rules", path: [...path, "deny-rules"], rule: denied },
    };
  }
  if (
    decided?.behavior === "ask" &&
    (decided.resolution?.source ||
      !["network-domain", "auto-classifier", "default-ask"].includes(decided.resolution?.step ?? ""))
  )
    delete decided.request.sessionGrant;
  if (decided) return decided;
  return {
    behavior: "ask",
    reason: "operation requires confirmation",
    request: context.request,
    resolution: { step: "default-ask", path: [...path, "default-ask"] },
  };
}
