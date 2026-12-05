import * as path from "node:path";
import { getPlanFilePath } from "../context/plans.js";
import type { PermissionContext, PermissionStepOutcome } from "./context.js";

/** Every declared path target of the call is the plan file. Reads the raw input: the tool writes to the path as given. */
function targetsOnlyPlanFile(context: PermissionContext): boolean {
  const pathKeys = context.capabilities.targets.pathKeys ?? [];
  if (pathKeys.length === 0) return false;
  const planPath = path.resolve(getPlanFilePath());
  return pathKeys.every((key) => {
    const value = context.input[key];
    return typeof value === "string" && value !== "" && path.resolve(value) === planPath;
  });
}

/**
 * Plan mode: decide by the tool's declared Plan Mode policy. Allow read-only
 * tools declared safe for planning, read-only shell commands and plan file
 * writes; ask for plan mode transitions; deny everything else, including any
 * tool without a valid declaration.
 */
export function resolvePlanModeDecision(context: PermissionContext): PermissionStepOutcome {
  const { tool, capabilities, shell } = context;
  const policy = capabilities.planModeAllowed;
  if (policy === true && context.readOnlyTool) {
    return { behavior: "allow", reason: "read-only tool allowed in plan mode" };
  }
  if (policy === "ask") {
    return { behavior: "ask", reason: "plan mode transition requires confirmation" };
  }
  if (policy === "read_only_command" && shell) {
    if (shell.analysis.isReadOnly) {
      return { behavior: "allow", reason: "read-only shell command allowed in plan mode" };
    }
    return { behavior: "deny", reason: `plan mode blocks non-read-only ${tool.name} commands` };
  }
  // Allow writing to the plan file
  if (policy === "plan_file_only" && targetsOnlyPlanFile(context)) {
    return { behavior: "allow", reason: "writing to plan file is allowed in plan mode" };
  }
  return { behavior: "deny", reason: `plan mode blocks ${tool.name}` };
}
