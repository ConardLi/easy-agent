import { createHash } from "node:crypto";
import { isProjectTrusted } from "../config/globalState.js";
import { activeHarness, harnessFor } from "../harness/active.js";
import { buildSandboxProfile, decideSandboxExecution, loadSandboxSettings } from "../sandbox/index.js";
import { getToolAllowedRoots } from "../tools/pathUtils.js";
import { runsInSandbox } from "./sandboxPolicy.js";
import type { PermissionContext } from "./context.js";
import type { PermissionScope, PermissionSettings } from "./types.js";
import type { Tool } from "../tools/Tool.js";

export function managedMode(harness = activeHarness()): PermissionSettings["mode"] | undefined {
  const setting = harness.values["permissions.mode"];
  return setting?.source === "policy" ? (setting.value as PermissionSettings["mode"]) : undefined;
}

export async function permissionScopeFor(
  workspace: string,
  permissions: PermissionSettings,
  tools: readonly Tool[],
): Promise<PermissionScope> {
  const scope: PermissionScope = {
    revision: "",
    workspace,
    fileRoots: getToolAllowedRoots(workspace),
    sandboxEnabled: false,
    allowWrite: [],
    denyWrite: [],
    denyRead: [],
    allowedDomains: [],
    deniedDomains: [],
  };
  try {
    const settings = await loadSandboxSettings(workspace);
    if (settings.enabled) {
      const { filesystem, network } = buildSandboxProfile({ cwd: workspace, settings, permissions, tools });
      Object.assign(scope, {
        sandboxEnabled: true,
        allowWrite: filesystem.allowWrite,
        denyWrite: filesystem.denyWrite,
        denyRead: filesystem.denyRead,
        allowedDomains: network.allowedDomains,
        deniedDomains: network.deniedDomains,
      });
    }
    if (managedMode(await harnessFor(workspace, { current: true })))
      scope.yoloBlockedReason = "Managed policy sets the permission mode.";
    else if (!(await isProjectTrusted(workspace))) scope.yoloBlockedReason = "YOLO requires a trusted workspace.";
    scope.revision = createHash("sha256").update(JSON.stringify({ scope, settings, permissions })).digest("hex");
  } catch {
    scope.yoloBlockedReason = "Cannot verify workspace trust or sandbox settings.";
  }
  return scope;
}

/** A no-prompt decision never authorizes a sandbox bypass, even a configured fallback. */
export async function yoloRestriction(context: PermissionContext): Promise<string | undefined> {
  if (managedMode()) return "Managed policy sets the permission mode.";
  if (!(await isProjectTrusted(context.params.cwd))) return "YOLO requires a trusted workspace.";
  if (context.input.dangerouslyDisableSandbox === true) return "YOLO cannot authorize a sandbox bypass.";
  if (context.capabilities.exec === "shell") {
    const settings = await loadSandboxSettings(context.params.cwd);
    if (
      settings.enabled &&
      (!runsInSandbox(context) ||
        decideSandboxExecution({ command: context.shell?.command ?? "" }, settings).mode !== "sandbox")
    )
      return "YOLO cannot run this command outside the configured sandbox.";
  }
  return;
}
