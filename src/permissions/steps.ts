import { resolveAutoClassifierDecision, resolveSafeAllowRules, resolveShellHardDeny } from "./autoMode.js";
import { findPermissionRule, type PermissionContext, type PermissionStepOutcome } from "./context.js";
import { resolvePlanModeDecision } from "./planMode.js";
import { isDangerousBashCommand } from "./rules.js";
import { resolveSandboxAutoAllow, runsInSandbox } from "./sandboxPolicy.js";
import type { PermissionMode, PermissionStepName } from "./types.js";
import { isDomainGated, resolveNetworkDomainDecision } from "./webFetchPolicy.js";

type Outcome = PermissionStepOutcome | undefined;

/** One named decision step. A step that does not apply to the call is skipped and left out of the decision path. */
export interface PermissionStep {
  readonly name: PermissionStepName;
  readonly applies?: (context: PermissionContext) => boolean;
  readonly run: (context: PermissionContext) => Outcome | Promise<Outcome>;
}

const hasShellCommand = (context: PermissionContext) => context.shell !== undefined;

function denyRules(context: PermissionContext): Outcome {
  const rule = findPermissionRule(context, "deny");
  return rule ? { behavior: "deny", reason: "matched deny rule", rule } : undefined;
}

const STEPS: { readonly [Name in Exclude<PermissionStepName, "resolve-capabilities">]: PermissionStep } = {
  // Per-domain permission runs in all modes, before any read-only
  // fast-path. (Read-only status alone must NOT auto-allow arbitrary domains.)
  "network-domain": { name: "network-domain", applies: isDomainGated, run: resolveNetworkDomainDecision },

  // Explicit shell deny rules must win before every read-only fast path,
  // including Plan Mode and Auto Mode.
  "shell-deny-rules": { name: "shell-deny-rules", applies: hasShellCommand, run: denyRules },

  // Coordination tools — their side effects are confined to Easy Agent's
  // own ~/.easy-agent state directory (planning state, team file + mailbox)
  // and never touch the user's workspace. Auto-approved in every mode
  // (including Plan Mode and Auto Mode, where they never reach the
  // classifier) so the model can plan / coordinate without UI prompts.
  //
  // Note: TeamDelete additionally cleans up agent-owned git worktrees, but
  // `removeAgentWorktree` refuses to delete dirty ones — so the user's
  // uncommitted work is never destroyed without their consent.
  coordination: {
    name: "coordination",
    applies: (context) => context.capabilities.coordination,
    run: (context) => ({ behavior: "allow", reason: `${context.tool.name} writes coordination-only state` }),
  },

  "plan-mode": { name: "plan-mode", run: resolvePlanModeDecision },

  // EnterPlanMode always requires user approval
  "always-ask": {
    name: "always-ask",
    applies: (context) => context.capabilities.alwaysAsk,
    run: () => ({ behavior: "ask", reason: "entering plan mode requires confirmation" }),
  },

  "shell-hard-deny": { name: "shell-hard-deny", applies: hasShellCommand, run: resolveShellHardDeny },

  "read-only": {
    name: "read-only",
    run: (context) => {
      if (context.shell) {
        return context.shell.analysis.isReadOnly ? { behavior: "allow", reason: "read-only shell command" } : undefined;
      }
      return context.readOnlyTool ? { behavior: "allow", reason: "read-only tool" } : undefined;
    },
  },

  "deny-rules": { name: "deny-rules", run: denyRules },

  "allow-rules": {
    name: "allow-rules",
    run: (context) => {
      const rule = findPermissionRule(context, "allow");
      return rule ? { behavior: "allow", reason: "matched allow rule", rule } : undefined;
    },
  },

  "safe-allow-rules": { name: "safe-allow-rules", run: resolveSafeAllowRules },

  "auto-classifier": { name: "auto-classifier", run: resolveAutoClassifierDecision },

  "sandbox-auto-allow": { name: "sandbox-auto-allow", applies: runsInSandbox, run: resolveSandboxAutoAllow },

  "dangerous-shell": {
    name: "dangerous-shell",
    applies: hasShellCommand,
    run: (context) =>
      context.shell && isDangerousBashCommand(context.shell.command)
        ? { behavior: "ask", reason: "dangerous shell command requires confirmation" }
        : undefined,
  },

  "default-ask": { name: "default-ask", run: () => ({ behavior: "ask", reason: "operation requires confirmation" }) },
};

type StepName = keyof typeof STEPS;

/** Steps that run first in every mode. */
const GATE_STEPS: readonly StepName[] = ["network-domain", "shell-deny-rules"];

/** Steps that follow the gate steps. Each list ends with a step that always decides. */
const MODE_STEPS: { readonly [Mode in PermissionMode]: readonly StepName[] } = {
  default: [
    "coordination",
    "always-ask",
    "read-only",
    "deny-rules",
    "allow-rules",
    "sandbox-auto-allow",
    "dangerous-shell",
    "default-ask",
  ],
  plan: ["coordination", "plan-mode"],
  auto: [
    "coordination",
    "always-ask",
    "deny-rules",
    "shell-hard-deny",
    "read-only",
    "safe-allow-rules",
    "auto-classifier",
  ],
};

export const gatePermissionSteps: readonly PermissionStep[] = GATE_STEPS.map((name) => STEPS[name]);

export function modePermissionSteps(mode: PermissionMode): readonly PermissionStep[] {
  return MODE_STEPS[mode].map((name) => STEPS[name]);
}

/** Names of the built-in steps for a mode, in evaluation order. */
export function permissionStepOrder(mode: PermissionMode): PermissionStepName[] {
  return [...GATE_STEPS, ...MODE_STEPS[mode]];
}
