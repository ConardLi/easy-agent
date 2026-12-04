import * as path from "node:path";
import { getPlanFilePath } from "../context/plans.js";
import type { BashReadOnlyAnalysis } from "../tools/bashReadOnlyAnalysis.js";
import { PLAN_ALLOWED_TOOLS } from "./rules.js";
import type { PermissionCheckParams, PermissionRequest, PermissionResponse } from "./types.js";

/** Plan mode: allow read-only tools, plan mode tools, plan file writes; deny everything else. */
export function resolvePlanModeDecision(
  params: PermissionCheckParams,
  request: PermissionRequest,
  bashAnalysis?: BashReadOnlyAnalysis,
): PermissionResponse {
  if (PLAN_ALLOWED_TOOLS.has(params.tool.name)) {
    return { behavior: "allow", reason: "read-only tool allowed in plan mode", request };
  }
  if (params.tool.name === "EnterPlanMode" || params.tool.name === "ExitPlanMode") {
    return { behavior: "ask", reason: "plan mode transition requires confirmation", request };
  }
  if (params.tool.name === "Bash") {
    if (bashAnalysis?.isReadOnly) {
      return { behavior: "allow", reason: "read-only shell command allowed in plan mode", request };
    }
    return { behavior: "deny", reason: "plan mode blocks non-read-only Bash commands", request };
  }
  // Allow writing to the plan file
  if (params.tool.name === "Write") {
    const filePath = typeof params.input.file_path === "string" ? params.input.file_path : "";
    const planPath = getPlanFilePath();
    if (filePath && path.resolve(filePath) === path.resolve(planPath)) {
      return { behavior: "allow", reason: "writing to plan file is allowed in plan mode", request };
    }
  }
  return { behavior: "deny", reason: `plan mode blocks ${params.tool.name}`, request };
}
