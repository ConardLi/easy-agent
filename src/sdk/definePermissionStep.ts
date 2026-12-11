/**
 * Permission steps an SDK caller adds to a runtime (`eagent/sdk/experimental`).
 *
 * `definePermissionStep()` validates a definition and returns a handle; the
 * runtime created with `permissionSteps: [handle]` runs the step for every
 * tool call of its sessions and their sub-agents, at its position among the
 * built-in steps. The function runs in this Node process as trusted code. It
 * sees a frozen copy of the call and a small public context, never the
 * permission layer's own objects. A deny always stands; an allow or an ask
 * never gets past deny rules, Plan Mode, the Auto Mode high-risk command list,
 * tools that always ask, an untrusted workspace, or a request to run outside
 * the sandbox. A step that throws, times out, or returns something else denies
 * the call.
 */

import type { PermissionContext } from "../permissions/context.js";
import {
  ANCHOR_PERMISSION_STEPS,
  type CustomPermissionStep,
  type CustomStepVerdict,
  installPermissionSteps,
  permissionStepProblems,
  type PermissionStepPosition,
  REPLACEABLE_PERMISSION_STEPS,
} from "../permissions/customSteps.js";
import { builtInPermissionSteps } from "../permissions/steps.js";
import type { PermissionBehavior, PermissionMode, PermissionStepName } from "../permissions/types.js";
import { AgentSdkError } from "./errors.js";

/** What a permission step learns about one tool call. Everything is a frozen copy. */
export interface PermissionStepCall {
  readonly toolName: string;
  /** The tool's input as the model sent it, after schema validation. */
  readonly input: Readonly<Record<string, unknown>>;
  /** The permission mode the call is checked in. */
  readonly mode: PermissionMode;
  /** The tool counts as read-only: it says so and its declaration does not contradict it. */
  readonly readOnly: boolean;
  /** What the tool declares it touches. */
  readonly capabilities: Readonly<{
    reads?: "workspace" | "any";
    writes?: "workspace" | "any";
    exec?: "shell";
    commandSyntax?: "posix";
    network: boolean;
    alwaysAsk: boolean;
    coordination: boolean;
  }>;
  /** The call's targets, read from the input fields the declaration names. */
  readonly targets: Readonly<{
    paths: readonly string[];
    command?: string;
    url?: string;
    domain?: string;
    ruleTarget?: string;
  }>;
  /** For a parsed shell command: whether it only reads. */
  readonly readOnlyCommand?: boolean;
  /** The one-line summary and risk a confirmation request would show. */
  readonly summary: string;
  readonly risk: string;
}

/** What a permission step's `decide` receives besides the call. */
export interface PermissionStepContext {
  /** Workspace directory of the session that makes the call. */
  readonly cwd: string;
  /** Session that makes the call; a sub-agent's calls carry its own id. Null outside a session. */
  readonly sessionId: string | null;
  /** The tool call being checked. Null outside a session. */
  readonly toolUseId: string | null;
  /** Aborted when the step's time runs out or the runtime is disposed. */
  readonly signal: AbortSignal;
}

/** A behavior, a behavior with a reason, or nothing to leave the call to the next step. */
export type PermissionStepVerdict = CustomStepVerdict;

/** A built-in step a custom step may replace. */
export type ReplaceablePermissionStep =
  | "read-only"
  | "allow-rules"
  | "safe-allow-rules"
  | "auto-classifier"
  | "dangerous-shell"
  | "default-ask";

export interface PermissionStepDefinition {
  /** Lowercase letters, digits, and `-`, starting with a letter; at most 64 characters; not a built-in step's name. */
  id: string;
  /** One line shown in the inventory and `/harness`. */
  description?: string;
  /** Run just before this step: a built-in step's name or the id of a custom step listed earlier. */
  before?: string;
  /** Run just after this step: a built-in step's name or the id of a custom step listed earlier. */
  after?: string;
  /** Run in place of this built-in step. */
  replace?: ReplaceablePermissionStep;
  /** Milliseconds `decide` may take; afterwards the call is denied. Default 10,000, at most 120,000. */
  timeoutMs?: number;
  /**
   * Decide the call: `"allow"`, `"ask"`, `"deny"`, `{ behavior, reason? }`,
   * or nothing to leave it to the next step.
   */
  decide(
    call: PermissionStepCall,
    context: PermissionStepContext,
  ): PermissionStepVerdict | Promise<PermissionStepVerdict>;
}

/** A validated permission step, to pass in `createAgentRuntime({ permissionSteps })`. */
export interface DefinedPermissionStep {
  readonly id: string;
  readonly description: string;
  readonly position: Readonly<{ before: string } | { after: string } | { replace: ReplaceablePermissionStep }>;
  readonly timeoutMs: number;
}

interface Definition {
  id: string;
  description: string;
  position: PermissionStepPosition;
  timeoutMs: number;
  decide: PermissionStepDefinition["decide"];
}

const definitions = new WeakMap<DefinedPermissionStep, Definition>();

const ID = /^[a-z][a-z0-9-]{0,63}$/;
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 120_000;
const DEFINITION_KEYS = new Set(["id", "description", "before", "after", "replace", "timeoutMs", "decide"]);
const BUILT_IN_NAMES = new Set<string>(["resolve-capabilities", ...ANCHOR_PERMISSION_STEPS]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

/**
 * Validate a permission step and return its handle. Throws an `AgentSdkError`
 * with code `permission_step` that lists every problem: the id, the position
 * (exactly one of `before`, `after`, `replace`; only the built-in steps that
 * decide what is otherwise allowed or asked can be replaced), the timeout,
 * or the `decide` function. Anchors that name custom steps are checked when
 * the runtime is created.
 */
export function definePermissionStep(definition: PermissionStepDefinition): DefinedPermissionStep {
  const raw: Record<string, unknown> = isPlainObject(definition) ? { ...definition } : {};
  const label = typeof raw.id === "string" && raw.id ? `permission step "${raw.id}"` : "permission step";
  const problems: string[] = [];
  if (!isPlainObject(definition)) problems.push("the definition must be an object");
  for (const key of Object.keys(raw)) {
    if (!DEFINITION_KEYS.has(key)) problems.push(`unknown field "${key}"`);
  }
  if (typeof raw.id !== "string" || !ID.test(raw.id)) {
    problems.push("id must start with a lowercase letter and use at most 64 lowercase letters, digits, or hyphens");
  } else if (BUILT_IN_NAMES.has(raw.id)) {
    problems.push(`"${raw.id}" is the name of a built-in step`);
  }
  if (raw.description !== undefined && (typeof raw.description !== "string" || !raw.description.trim())) {
    problems.push("description must be text");
  }
  if (typeof raw.decide !== "function") problems.push("decide must be a function");

  const given = (["before", "after", "replace"] as const).filter((key) => raw[key] !== undefined);
  let position: PermissionStepPosition | undefined;
  if (given.length !== 1) {
    problems.push("give exactly one of before, after, or replace");
  } else {
    const key = given[0]!;
    const anchor = raw[key];
    if (typeof anchor !== "string" || !anchor) {
      problems.push(`${key} must be the name of a step`);
    } else if (key === "replace") {
      if (!REPLACEABLE_PERMISSION_STEPS.includes(anchor as PermissionStepName)) {
        problems.push(
          BUILT_IN_NAMES.has(anchor)
            ? `the built-in step "${anchor}" enforces a boundary and cannot be replaced; replaceable steps are ${REPLACEABLE_PERMISSION_STEPS.join(", ")}`
            : `replace must name a built-in step: ${REPLACEABLE_PERMISSION_STEPS.join(", ")}`,
        );
      } else {
        position = { replace: anchor as PermissionStepName };
      }
    } else if (anchor === "resolve-capabilities") {
      problems.push(`no step can run ${key} "resolve-capabilities"`);
    } else {
      position = key === "before" ? { before: anchor } : { after: anchor };
    }
  }
  const timeoutMs = raw.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!(Number.isSafeInteger(timeoutMs) && Number(timeoutMs) > 0 && Number(timeoutMs) <= MAX_TIMEOUT_MS)) {
    problems.push(`timeoutMs must be a positive integer of at most ${MAX_TIMEOUT_MS}`);
  }

  if (problems.length > 0) {
    throw new AgentSdkError("permission_step", `Invalid ${label}: ${problems.join("; ")}.`);
  }

  const stored: Definition = {
    id: raw.id as string,
    description: typeof raw.description === "string" ? raw.description.trim() : "",
    position: deepFreeze({ ...position! }),
    timeoutMs: timeoutMs as number,
    decide: raw.decide as PermissionStepDefinition["decide"],
  };
  const handle: DefinedPermissionStep = Object.freeze({
    id: stored.id,
    description: stored.description,
    position: stored.position as DefinedPermissionStep["position"],
    timeoutMs: stored.timeoutMs,
  });
  definitions.set(handle, stored);
  return handle;
}

function callOf(context: PermissionContext): PermissionStepCall {
  const { capabilities, targets, request } = context;
  return deepFreeze({
    toolName: context.tool.name,
    input: structuredClone(context.input),
    mode: context.mode,
    readOnly: context.readOnlyTool,
    capabilities: {
      ...(capabilities.reads ? { reads: capabilities.reads } : {}),
      ...(capabilities.writes ? { writes: capabilities.writes } : {}),
      ...(capabilities.exec ? { exec: capabilities.exec } : {}),
      ...(capabilities.commandSyntax ? { commandSyntax: capabilities.commandSyntax } : {}),
      network: capabilities.network !== undefined,
      alwaysAsk: capabilities.alwaysAsk,
      coordination: capabilities.coordination,
    },
    targets: {
      paths: [...targets.paths],
      ...(targets.command !== undefined ? { command: targets.command } : {}),
      ...(targets.url !== undefined ? { url: targets.url } : {}),
      ...(targets.domain !== undefined ? { domain: targets.domain } : {}),
      ...(targets.ruleTarget !== undefined ? { ruleTarget: targets.ruleTarget } : {}),
    },
    ...(context.shell ? { readOnlyCommand: context.shell.analysis.isReadOnly } : {}),
    summary: request.summary,
    risk: request.risk,
  });
}

function runtimeStep(
  definition: Definition,
  placed: { id: string; position: PermissionStepPosition; pluginId?: string } = definition,
): CustomPermissionStep {
  return Object.freeze({
    id: placed.id,
    description: definition.description,
    position: placed.position,
    timeoutMs: definition.timeoutMs,
    ...(placed.pluginId ? { pluginId: placed.pluginId } : {}),
    async decide(context: PermissionContext, signal: AbortSignal): Promise<unknown> {
      const call = callOf(context);
      const publicContext: PermissionStepContext = Object.freeze({
        cwd: context.params.cwd,
        sessionId: context.params.sessionId ?? null,
        toolUseId: context.params.toolUseId ?? null,
        signal,
      });
      return definition.decide(call, publicContext);
    },
  });
}

/**
 * @internal Install the permission steps of `createAgentRuntime({ permissionSteps })`
 * in the runtime being created. Fails with code `permission_step` for a value
 * `definePermissionStep()` did not return, two steps with one id, two
 * replacements of one built-in step, and a position that names no step (or a
 * custom step listed later).
 */
export function registerDefinedPermissionSteps(steps: readonly DefinedPermissionStep[]): void {
  if (!Array.isArray(steps)) {
    throw new AgentSdkError("permission_step", "AgentRuntimeOptions.permissionSteps must be an array.");
  }
  const runtimeSteps = steps.map((handle, index) => {
    const definition = definitions.get(handle);
    if (!definition) {
      throw new AgentSdkError(
        "permission_step",
        `AgentRuntimeOptions.permissionSteps[${index}] was not created by definePermissionStep().`,
      );
    }
    return runtimeStep(definition);
  });
  const problems = permissionStepProblems(runtimeSteps, builtInPermissionSteps());
  if (problems.length > 0) {
    throw new AgentSdkError("permission_step", `Invalid permission steps: ${problems.join("; ")}.`);
  }
  installPermissionSteps(runtimeSteps);
}

export type { PermissionBehavior, PermissionMode };

/** @internal The id and position of a step handle, or undefined for a value `definePermissionStep()` did not return. */
export function definedPermissionStepOf(handle: unknown): { id: string; position: PermissionStepPosition } | undefined {
  const definition =
    handle !== null && typeof handle === "object" ? definitions.get(handle as DefinedPermissionStep) : undefined;
  return definition ? { id: definition.id, position: definition.position } : undefined;
}

/** @internal The runtime step of a handle under another id and position (a plugin's steps are namespaced). */
export function buildDefinedPermissionStep(
  handle: unknown,
  placed: { id: string; position: PermissionStepPosition; pluginId?: string },
): CustomPermissionStep | undefined {
  const definition =
    handle !== null && typeof handle === "object" ? definitions.get(handle as DefinedPermissionStep) : undefined;
  return definition
    ? runtimeStep(definition, { ...placed, position: Object.freeze({ ...placed.position }) })
    : undefined;
}

/** @internal Problems with a list of custom steps placed among the built-in steps. */
export function permissionStepListProblems(steps: readonly CustomPermissionStep[]): string[] {
  return permissionStepProblems(steps, builtInPermissionSteps());
}
