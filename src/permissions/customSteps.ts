/**
 * Permission steps an SDK caller adds to a runtime.
 *
 * A custom step sits at a position relative to the built-in steps of
 * `steps.ts`: before or after one of them (or after another custom step), or
 * in place of a built-in step that only decides what is otherwise allowed or
 * asked. Its verdict narrows freely: a deny always stands. An allow or an ask
 * never gets past the boundaries below, wherever the step sits: deny rules,
 * Plan Mode, the Auto Mode high-risk command list, tools that always ask, an
 * untrusted workspace, and a request to leave the OS sandbox. A step that
 * throws, times out, or returns something else denies the call.
 */

import { isProjectTrusted } from "../config/globalState.js";
import { pluginOffByAgent } from "../harness/resources.js";
import { defineRuntimeState } from "../state/runtimeScope.js";
import { loadSandboxSettings, splitCommand } from "../sandbox/index.js";
import { findPermissionRule, type PermissionContext, type PermissionStepOutcome } from "./context.js";
import { resolvePlanModeDecision } from "./planMode.js";
import { findFirstMatchingRule, isHardDeniedBashCommand } from "./rules.js";
import type {
  PermissionBehavior,
  PermissionBoundaryName,
  PermissionMatchedRule,
  PermissionMode,
  PermissionStepName,
} from "./types.js";

/** Where a custom step goes: before or after a step, or in place of a replaceable built-in step. */
export type PermissionStepPosition = { before: string } | { after: string } | { replace: PermissionStepName };

/** What a custom step returns: a behavior, a behavior with a reason, or nothing to pass. */
export type CustomStepVerdict =
  | PermissionBehavior
  | { behavior: PermissionBehavior; reason?: string }
  | null
  | undefined;

/** A custom step as the permission layer runs it. */
export interface CustomPermissionStep {
  readonly id: string;
  readonly description: string;
  readonly position: PermissionStepPosition;
  readonly timeoutMs: number;
  /** Runs the caller's function on a snapshot of the call; rejects on failure or an invalid result. */
  readonly decide: (context: PermissionContext, signal: AbortSignal) => Promise<unknown>;
  /** The plugin whose extensions provide the step; absent for one the SDK caller defined. */
  readonly pluginId?: string;
}

/** Built-in steps a custom step may take the place of: they only decide what is otherwise allowed or asked. */
export const REPLACEABLE_PERMISSION_STEPS: readonly PermissionStepName[] = [
  "read-only",
  "allow-rules",
  "safe-allow-rules",
  "auto-classifier",
  "dangerous-shell",
  "default-ask",
];

/** Built-in step names a custom step may be placed against. */
export const ANCHOR_PERMISSION_STEPS: readonly PermissionStepName[] = [
  "yolo",
  "network-domain",
  "shell-deny-rules",
  "coordination",
  "plan-mode",
  "always-ask",
  "shell-hard-deny",
  "read-only",
  "deny-rules",
  "allow-rules",
  "safe-allow-rules",
  "auto-classifier",
  "sandbox-auto-allow",
  "dangerous-shell",
  "default-ask",
];

const state = defineRuntimeState("permissionSteps", () => ({
  steps: [] as CustomPermissionStep[],
  /** Steps from plugin extensions, placed after the SDK caller's and replaced as a whole when plugins reload. */
  pluginSteps: [] as CustomPermissionStep[],
}));

/** One entry of a composed step list: a built-in step, possibly replaced, or a custom step. */
export type ComposedStep =
  | { kind: "built-in"; name: PermissionStepName; replacedBy?: CustomPermissionStep }
  | { kind: "custom"; step: CustomPermissionStep };

export class PermissionStepConflictError extends Error {}

const nameOf = (entry: ComposedStep) => (entry.kind === "built-in" ? entry.name : entry.step.id);

/**
 * Place `custom` into `lists` (the gate list and a mode's list), in order.
 * Returns the problems; a step anchored to a built-in step the mode does not
 * run is left out of that mode.
 */
function place(lists: ComposedStep[][], custom: readonly CustomPermissionStep[], known: ReadonlySet<string>): string[] {
  const problems: string[] = [];
  const placed = new Set<string>();
  // Custom steps placed after an anchor, so later ones go after earlier ones.
  const afterOf = new Map<string, number>();
  for (const step of custom) {
    const position = step.position;
    const anchor = "before" in position ? position.before : "after" in position ? position.after : position.replace;
    if (!known.has(anchor) && !placed.has(anchor)) {
      problems.push(
        custom.some((other) => other.id === anchor)
          ? `permission step "${step.id}" is placed against "${anchor}", which comes later in the list`
          : `permission step "${step.id}" is placed against "${anchor}", which is not a permission step`,
      );
      continue;
    }
    placed.add(step.id);
    for (const list of lists) {
      const index = list.findIndex((entry) => nameOf(entry) === anchor);
      if (index < 0) continue;
      if ("replace" in position) {
        const entry = list[index]!;
        if (entry.kind === "built-in") list[index] = { kind: "built-in", name: entry.name, replacedBy: step };
        continue;
      }
      if ("before" in position) {
        list.splice(index, 0, { kind: "custom", step });
        continue;
      }
      const key = `${lists.indexOf(list)}:${anchor}`;
      const offset = afterOf.get(key) ?? 0;
      list.splice(index + 1 + offset, 0, { kind: "custom", step });
      afterOf.set(key, offset + 1);
    }
  }
  return problems;
}

/** Problems with a list of custom steps: duplicate ids, two replacements of one step, unknown anchors. */
export function permissionStepProblems(
  custom: readonly CustomPermissionStep[],
  builtIn: { gate: readonly PermissionStepName[]; modes: Record<PermissionMode, readonly PermissionStepName[]> },
): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  const replaced = new Map<string, string>();
  for (const step of custom) {
    if (ids.has(step.id)) problems.push(`two permission steps have the id "${step.id}"`);
    ids.add(step.id);
    if ("replace" in step.position) {
      const other = replaced.get(step.position.replace);
      if (other) {
        problems.push(
          `permission steps "${other}" and "${step.id}" both replace the built-in step "${step.position.replace}"`,
        );
      }
      replaced.set(step.position.replace, step.id);
    }
  }
  if (problems.length > 0) return problems;
  const known = new Set<string>(ANCHOR_PERMISSION_STEPS);
  const lists = [builtIn.gate, ...Object.values(builtIn.modes)].map((names) =>
    names.map((name): ComposedStep => ({ kind: "built-in", name })),
  );
  return place(lists, custom, known);
}

/** The gate list and a mode's list with the runtime's custom steps placed in them. */
export function composeSteps(
  gate: readonly PermissionStepName[],
  mode: readonly PermissionStepName[],
  custom: readonly CustomPermissionStep[] = customPermissionSteps(),
): { gate: ComposedStep[]; mode: ComposedStep[] } {
  const lists = [gate, mode].map((names) => names.map((name): ComposedStep => ({ kind: "built-in", name })));
  if (custom.length > 0) place(lists, custom, new Set(ANCHOR_PERMISSION_STEPS));
  return { gate: lists[0]!, mode: lists[1]! };
}

/** Install the runtime's custom steps once, before the workspace loads; `problems` must be empty. */
export function installPermissionSteps(steps: readonly CustomPermissionStep[]): void {
  const current = state();
  if (current.steps.length > 0) throw new PermissionStepConflictError("Permission steps are already installed.");
  current.steps = [...steps];
}

/** Replace the steps of plugin extensions; `permissionStepProblems` must report nothing for the combined list. */
export function setPluginPermissionSteps(steps: readonly CustomPermissionStep[]): void {
  state().pluginSteps = [...steps];
}

/** The steps the SDK caller installed. */
export function sdkPermissionSteps(): readonly CustomPermissionStep[] {
  return state().steps;
}

/**
 * The custom steps of the runtime in scope, in the order given: the SDK
 * caller's, then those of plugin extensions the active Agent keeps.
 */
export function customPermissionSteps(): readonly CustomPermissionStep[] {
  const current = state();
  if (current.pluginSteps.length === 0) return current.steps;
  return [...current.steps, ...current.pluginSteps.filter((step) => !pluginOffByAgent(step.pluginId))];
}

// ─── Running a custom step ──────────────────────────────────────────────────

function verdictOf(id: string, returned: unknown): PermissionStepOutcome | undefined {
  if (returned === undefined || returned === null) return undefined;
  const behaviors = new Set(["allow", "ask", "deny"]);
  if (typeof returned === "string") {
    if (!behaviors.has(returned)) throw new Error(`returned an invalid result: "${returned}"`);
    return { behavior: returned as PermissionBehavior, reason: `permission step "${id}" decided ${returned}` };
  }
  if (typeof returned !== "object" || Array.isArray(returned)) {
    throw new Error("returned an invalid result: expected allow, ask, deny, { behavior, reason? }, or nothing");
  }
  const { behavior, reason, ...rest } = returned as Record<string, unknown>;
  if (typeof behavior !== "string" || !behaviors.has(behavior)) {
    throw new Error(`returned an invalid result: behavior must be allow, ask, or deny`);
  }
  if (reason !== undefined && (typeof reason !== "string" || !reason.trim())) {
    throw new Error("returned an invalid result: reason must be text");
  }
  if (Object.keys(rest).length > 0)
    throw new Error(`returned an invalid result: unknown field "${Object.keys(rest)[0]}"`);
  return {
    behavior: behavior as PermissionBehavior,
    reason: typeof reason === "string" ? reason.trim() : `permission step "${id}" decided ${behavior}`,
  };
}

/**
 * Run one custom step. The caller's function gets a frozen copy of the call
 * and an abort signal that fires on its timeout. Failure, timeout, and an
 * invalid result reject, which `checkPermission` turns into a deny.
 */
export async function runCustomStep(
  step: CustomPermissionStep,
  context: PermissionContext,
  runtimeSignal: AbortSignal,
): Promise<PermissionStepOutcome | undefined> {
  const timeout = new AbortController();
  const signal = AbortSignal.any([timeout.signal, runtimeSignal]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopWaiting = () => {};
  const stopped = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timeout.abort(new Error(`timed out after ${step.timeoutMs} ms`));
    }, step.timeoutMs);
    const onAbort = () =>
      reject(
        timeout.signal.aborted
          ? new Error(`timed out after ${step.timeoutMs} ms`)
          : new Error("the runtime was disposed"),
      );
    signal.addEventListener("abort", onAbort, { once: true });
    stopWaiting = () => signal.removeEventListener("abort", onAbort);
  });
  try {
    if (signal.aborted) throw new Error("the runtime was disposed");
    const returned = step.decide(context, signal);
    returned.catch(() => {});
    const outcome = verdictOf(step.id, await Promise.race([returned, stopped]));
    if (!outcome || outcome.behavior === "deny") return outcome;
    const boundary = await boundaryFor(context, outcome.behavior);
    if (!boundary) return outcome;
    return {
      behavior: boundary.behavior,
      reason: `${boundary.reason} (permission step "${step.id}" returned ${outcome.behavior})`,
      ...(boundary.rule ? { rule: boundary.rule } : {}),
      boundary: { name: boundary.name, overridden: outcome.behavior },
    };
  } finally {
    clearTimeout(timer);
    stopWaiting();
  }
}

// ─── Boundaries ─────────────────────────────────────────────────────────────

interface Boundary {
  name: PermissionBoundaryName;
  behavior: PermissionBehavior;
  reason: string;
  rule?: PermissionMatchedRule;
}

/** A deny rule matching the call, or for a parsed shell command, any of its subcommands. */
export function denyRuleFor(context: PermissionContext): PermissionMatchedRule | undefined {
  const direct = findPermissionRule(context, "deny");
  if (direct || !context.shell) return direct;
  let subcommands: string[];
  try {
    subcommands = splitCommand(context.shell.command.replace(/\\\n/g, "").replace(/\r?\n/g, ";"));
  } catch {
    return undefined;
  }
  for (const command of subcommands) {
    const plain = command.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)+/, "").replace(/[ \t]+/g, " ");
    for (const source of ["session", "settings"] as const) {
      const rules = source === "session" ? context.sessionRules.deny : context.settings.deny;
      const rule =
        findFirstMatchingRule(rules, context.tool.name, { command }, { kind: "command", command }) ??
        findFirstMatchingRule(rules, context.tool.name, { command: plain }, { kind: "command", command: plain });
      if (rule !== undefined) return { rule, list: "deny", source };
    }
  }
  return undefined;
}

function readOnlyCall(context: PermissionContext): boolean {
  return context.shell ? context.shell.analysis.isReadOnly : context.readOnlyTool;
}

/**
 * The boundary a custom allow or ask cannot get past for this call, if any.
 * Deny rules, Plan Mode, and the Auto Mode high-risk list turn either into
 * the built-in decision; tools that always ask, an untrusted workspace (for a
 * call that is not read-only), and a request to run outside the sandbox turn
 * an allow into an ask.
 */
export async function boundaryFor(
  context: PermissionContext,
  behavior: "allow" | "ask",
): Promise<Boundary | undefined> {
  const rule = denyRuleFor(context);
  if (rule) return { name: "deny-rules", behavior: "deny", reason: "matched deny rule", rule };

  if (context.mode === "plan" && !context.capabilities.coordination) {
    const plan = resolvePlanModeDecision(context);
    if (plan.behavior === "deny") return { name: "plan-mode", behavior: "deny", reason: plan.reason };
    if (plan.behavior === "ask" && behavior === "allow") {
      return { name: "plan-mode", behavior: "ask", reason: plan.reason };
    }
  }
  if (
    (context.mode === "auto" || context.mode === "yolo") &&
    context.shell &&
    isHardDeniedBashCommand(context.shell.command)
  ) {
    return { name: "shell-hard-deny", behavior: "deny", reason: "high-risk shell command blocked in auto mode" };
  }
  if (behavior === "ask") return undefined;

  if (context.mode !== "plan" && context.capabilities.alwaysAsk) {
    return { name: "always-ask", behavior: "ask", reason: `${context.tool.name} always requires confirmation` };
  }
  if (!readOnlyCall(context) && !(await trusted(context.params.cwd))) {
    return {
      name: "workspace-trust",
      behavior: "ask",
      reason: "the workspace is not trusted, so a permission step cannot approve this call",
    };
  }
  if (context.shell && context.input.dangerouslyDisableSandbox === true && (await sandboxBypassPossible(context))) {
    return {
      name: "sandbox",
      behavior: "ask",
      reason: "running a command outside the sandbox requires confirmation",
    };
  }
  return undefined;
}

async function trusted(cwd: string): Promise<boolean> {
  try {
    return await isProjectTrusted(cwd);
  } catch {
    return false;
  }
}

/** The sandbox is on and lets a command leave it; settings that fail to load count as yes. */
async function sandboxBypassPossible(context: PermissionContext): Promise<boolean> {
  try {
    const settings = await loadSandboxSettings(context.params.cwd);
    return settings.enabled && settings.allowUnsandboxedCommands;
  } catch {
    return true;
  }
}
