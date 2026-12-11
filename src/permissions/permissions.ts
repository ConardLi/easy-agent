import { isAutoModeCircuitBroken, notifyCircuitBreakOnce } from "./autoModeState.js";
import { buildPermissionContext, type PermissionContext } from "./context.js";
import {
  buildFallbackPermissionRequest,
  buildPermissionRuleHint,
  summarizePermissionRequest,
} from "./requestSummary.js";
import { loadPermissionSettings, matchesPermissionRule } from "./rules.js";
import { logWarn } from "../utils/log.js";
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

  const gated = await runPermissionSteps(permissionStepsFor(mode).gate, context, path);
  if (gated) return gated;

  // Auto Mode: replace the legacy "allow everything" short-circuit with a
  // real decision pipeline (deny rules → Bash fast-path → AI classifier →
  // degrade to ask). Its steps are listed separately so the default / plan
  // paths are unchanged.
  //
  // If the classifier's circuit breaker has tripped (repeated failures), we
  // skip the classifier entirely and use the default-mode steps — i.e.
  // behave as manual confirmation — notifying once.
  let stepMode = mode;
  if (mode === "auto" && isAutoModeCircuitBroken()) {
    notifyCircuitBreakOnce();
    stepMode = "default";
  }

  const decided = await runPermissionSteps(permissionStepsFor(stepMode).mode, context, path);
  if (decided) return decided;
  return {
    behavior: "ask",
    reason: "operation requires confirmation",
    request: context.request,
    resolution: { step: "default-ask", path: [...path, "default-ask"] },
  };
}
