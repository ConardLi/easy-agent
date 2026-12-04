import { loadSandboxSettings, shouldUseSandbox, splitCommand } from "../sandbox/index.js";
import { extractBashCommand, findFirstMatchingRule } from "./rules.js";
import type {
  PermissionBehavior,
  PermissionCheckParams,
  PermissionRequest,
  PermissionResponse,
  PermissionRuleSet,
  PermissionSettings,
} from "./types.js";

/**
 * Sandbox auto-allow path.
 *
 * Pre-condition: caller has confirmed the command WILL be sandboxed
 * (sandbox.enabled + autoAllowBashIfSandboxed + shouldUseSandbox).
 *
 * Decision tree:
 *   1. Any subcommand hits a Bash deny rule → deny (security boundary)
 *   2. Full command or any subcommand hits a Bash ask rule → ask
 *   3. Otherwise → allow (sandbox is the safety net)
 *
 * The per-subcommand deny check is the SECURITY-critical part: a
 * compound command like `echo hi && rm -rf /` would not match
 * `Bash(rm:*)` against the full command string. We must split first.
 */
export function checkSandboxAutoAllow(
  command: string,
  rules: { allow: string[]; deny: string[] },
  sessionRules: { allow: string[]; deny: string[] },
): { behavior: PermissionBehavior; reason: string } {
  const allDenyRules = [...sessionRules.deny, ...rules.deny];
  const allAllowRules = [...sessionRules.allow, ...rules.allow];

  let subcommands: string[];
  try {
    subcommands = splitCommand(command);
  } catch {
    subcommands = [command];
  }
  if (subcommands.length === 0) subcommands = [command];

  // Pass 1: deny on any subcommand wins.
  for (const sub of subcommands) {
    const denyRule = findFirstMatchingRule(allDenyRules, "Bash", { command: sub });
    if (denyRule) {
      return { behavior: "deny", reason: `subcommand "${sub}" matched deny rule "${denyRule}"` };
    }
  }
  // Also check full-command deny (covers wildcard rules like `Bash(*evil*)`
  // that match the full string but no individual subcommand).
  const fullDeny = findFirstMatchingRule(allDenyRules, "Bash", { command });
  if (fullDeny) {
    return { behavior: "deny", reason: `command matched deny rule "${fullDeny}"` };
  }

  // Pass 2: ask on any subcommand or full command.
  for (const sub of subcommands) {
    const askRule = findFirstMatchingRule(allAllowRules, "Bash", { command: sub });
    if (askRule === undefined) continue;
    // A matching allow rule short-circuits to allow if sandboxed; we
    // continue scanning for ask-style rules separately. Easy-agent
    // doesn't have a separate ask-list (only allow/deny), so we treat
    // an allow match as "explicit allow" — return early.
    return { behavior: "allow", reason: `subcommand "${sub}" matched allow rule "${askRule}"` };
  }

  return {
    behavior: "allow",
    reason: "auto-allowed inside sandbox (autoAllowBashIfSandboxed)",
  };
}

/**
 * Sandbox auto-allow gate. If the user has the sandbox on AND policy
 * says "auto-allow when sandboxed", the confirmation dialog is skipped
 * for Bash — but only after running per-subcommand deny checks. The
 * sandbox is the ultimate safety net; explicit deny rules still apply.
 */
export async function resolveSandboxAutoAllow(
  params: PermissionCheckParams,
  request: PermissionRequest,
  settings: PermissionSettings,
  sessionRules: PermissionRuleSet,
): Promise<PermissionResponse | null> {
  const command = extractBashCommand(params.input);
  let sandboxSettings;
  try {
    sandboxSettings = await loadSandboxSettings(params.cwd);
  } catch {
    sandboxSettings = null;
  }
  if (
    sandboxSettings?.enabled &&
    sandboxSettings.autoAllowBashIfSandboxed &&
    shouldUseSandbox(
      {
        command,
        dangerouslyDisableSandbox: params.input.dangerouslyDisableSandbox === true,
      },
      sandboxSettings,
    )
  ) {
    const decision = checkSandboxAutoAllow(command, { allow: settings.allow, deny: settings.deny }, sessionRules);
    return { behavior: decision.behavior, reason: decision.reason, request };
  }
  return null;
}
