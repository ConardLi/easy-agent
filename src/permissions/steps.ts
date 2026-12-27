import { resolveAutoClassifierDecision, resolveSafeAllowRules, resolveShellHardDeny } from "./autoMode.js";
import { findPermissionRule, type PermissionContext, type PermissionStepOutcome } from "./context.js";
import { resolvePlanModeDecision } from "./planMode.js";
import { isDangerousBashCommand } from "./rules.js";
import { resolveSandboxAutoAllow, runsInSandbox } from "./sandboxPolicy.js";
import { currentRuntimeScope } from "../state/runtimeScope.js";
import {
  type ComposedStep,
  composeSteps,
  denyRuleFor,
  customPermissionSteps,
  REPLACEABLE_PERMISSION_STEPS,
  runCustomStep,
} from "./customSteps.js";
import type { PermissionMode, PermissionStepId, PermissionStepName } from "./types.js";
import { isDomainGated, resolveNetworkDomainDecision } from "./webFetchPolicy.js";

type Outcome = PermissionStepOutcome | undefined;

/** One named decision step. A step that does not apply to the call is skipped and left out of the decision path. */
export interface PermissionStep {
  readonly name: PermissionStepId;
  /** `sdk` for a step an SDK caller added. */
  readonly source?: "sdk";
  readonly applies?: (context: PermissionContext) => boolean;
  readonly run: (context: PermissionContext) => Outcome | Promise<Outcome>;
}

const hasShellCommand = (context: PermissionContext) => context.shell !== undefined;

function denyRules(context: PermissionContext): Outcome {
  const rule = denyRuleFor(context);
  return rule ? { behavior: "deny", reason: "matched deny rule", rule } : undefined;
}

const STEPS: { readonly [Name in Exclude<PermissionStepName, "resolve-capabilities">]: PermissionStep } = {
  yolo: { name: "yolo", run: () => ({ behavior: "allow", reason: "YOLO enabled for this session" }) },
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

  // Plan transitions and connection setup always require user approval.
  "always-ask": {
    name: "always-ask",
    applies: (context) => context.capabilities.alwaysAsk,
    run: (context) => ({
      behavior: "ask",
      reason: context.tool.permissionPreview
        ? "This operation needs your explicit approval."
        : "entering plan mode requires confirmation",
    }),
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
  yolo: ["deny-rules", "shell-hard-deny", "always-ask", "coordination", "read-only", "yolo"],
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

/** The built-in step names: the gate steps and each mode's steps. */
export function builtInPermissionSteps(): {
  gate: readonly PermissionStepName[];
  modes: Record<PermissionMode, readonly PermissionStepName[]>;
} {
  return { gate: GATE_STEPS, modes: { ...MODE_STEPS } };
}

function runnable(entry: ComposedStep): PermissionStep {
  if (entry.kind === "built-in" && !entry.replacedBy) return STEPS[entry.name as StepName];
  const step = entry.kind === "custom" ? entry.step : entry.replacedBy!;
  const signal = currentRuntimeScope().signal;
  return { name: step.id, source: "sdk", run: (context) => runCustomStep(step, context, signal) };
}

/**
 * The gate steps and a mode's steps to run, with the custom steps of the
 * runtime in scope placed among them. Without custom steps these are the
 * built-in lists.
 */
export function permissionStepsFor(mode: PermissionMode): {
  gate: readonly PermissionStep[];
  mode: readonly PermissionStep[];
} {
  if (customPermissionSteps().length === 0) return { gate: gatePermissionSteps, mode: modePermissionSteps(mode) };
  const composed = composeSteps(GATE_STEPS, MODE_STEPS[mode]);
  return { gate: composed.gate.map(runnable), mode: composed.mode.map(runnable) };
}

/**
 * Step ids for a mode, in evaluation order: the built-in steps and the custom
 * steps of the runtime in scope. A replaced built-in step shows the id of the
 * step that takes its place.
 */
export function permissionStepOrder(mode: PermissionMode): PermissionStepId[] {
  const composed = composeSteps(GATE_STEPS, MODE_STEPS[mode]);
  return [...composed.gate, ...composed.mode].map((entry) =>
    entry.kind === "custom" ? entry.step.id : (entry.replacedBy?.id ?? entry.name),
  );
}

const BUILT_IN_DESCRIPTIONS: Record<StepName, string> = {
  yolo: "Skips routine confirmations for the explicitly enabled live session.",
  "network-domain": "Per-domain decision for fetch-like tools: preapproved hosts, domain deny and allow rules.",
  "shell-deny-rules": "Deny rules for shell commands, before any read-only fast path.",
  coordination: "Allows tools whose side effects stay in Easy Agent's own coordination state.",
  "plan-mode": "Plan Mode: read-only tools and commands, and writes to the plan file.",
  "always-ask": "Tools that always ask for confirmation, such as entering Plan Mode.",
  "shell-hard-deny": "High-risk shell commands blocked in Auto and YOLO.",
  "read-only": "Allows read-only tools and read-only shell commands.",
  "deny-rules": "Deny rules from the session and the settings.",
  "allow-rules": "Allow rules from the session and the settings.",
  "safe-allow-rules": "Allow rules in Auto Mode, without the ones that would bypass the classifier.",
  "auto-classifier": "The Auto Mode classifier.",
  "sandbox-auto-allow": "Allows shell commands that run in the OS sandbox, after per-subcommand deny rules.",
  "dangerous-shell": "Asks before destructive shell commands.",
  "default-ask": "Asks for confirmation.",
};

/** A permission step as the inventory and `/harness` list it. */
export interface PermissionStepListing {
  name: PermissionStepId;
  source: "built-in" | "sdk" | "plugin";
  /** For a step from a plugin extension: the plugin. */
  pluginId?: string;
  description: string;
  /** For a built-in step: a custom step may take its place. */
  replaceable: boolean;
  /** For a custom step: where it was placed. */
  position?: { before?: string; after?: string; replace?: string };
  /** For a replaced built-in step: the custom step in its place. */
  replacedBy?: string;
  /** Index in each mode's evaluation order; absent for a mode that does not run the step. */
  order: Partial<Record<PermissionMode, number>>;
}

/**
 * Every built-in step and every custom step of the runtime in scope, with
 * its index in each mode's evaluation order (`permissionStepOrder`).
 */
export function listPermissionSteps(): PermissionStepListing[] {
  const items = new Map<string, PermissionStepListing>();
  for (const mode of ["default", "auto", "plan", "yolo"] as const) {
    const composed = composeSteps(GATE_STEPS, MODE_STEPS[mode]);
    [...composed.gate, ...composed.mode].forEach((entry, index) => {
      if (entry.kind === "built-in") {
        const builtIn = items.get(entry.name) ?? {
          name: entry.name,
          source: "built-in" as const,
          description: BUILT_IN_DESCRIPTIONS[entry.name as StepName],
          replaceable: REPLACEABLE_PERMISSION_STEPS.includes(entry.name),
          order: {},
          ...(entry.replacedBy ? { replacedBy: entry.replacedBy.id } : {}),
        };
        items.set(entry.name, builtIn);
        if (!entry.replacedBy) {
          builtIn.order[mode] = index;
          return;
        }
      }
      const step = entry.kind === "custom" ? entry.step : entry.replacedBy!;
      const custom = items.get(step.id) ?? {
        name: step.id,
        source: step.pluginId ? ("plugin" as const) : ("sdk" as const),
        ...(step.pluginId ? { pluginId: step.pluginId } : {}),
        description: step.description,
        replaceable: false,
        position: { ...step.position },
        order: {},
      };
      items.set(step.id, custom);
      custom.order[mode] = index;
    });
  }
  return [...items.values()];
}
