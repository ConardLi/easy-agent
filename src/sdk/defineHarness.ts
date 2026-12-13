/**
 * One definition of an Agent made of settings and code components
 * (`eagent/sdk/experimental`).
 *
 * `defineHarness()` puts a base Agent (a name, or another definition), the
 * settings of a Harness spec, model roles, and the handles of `defineTool()`,
 * `definePromptSection()`, `defineContextSource()`,
 * `defineCompactionStrategy()`, `definePermissionStep()`, and `defineHook()`
 * into one validated, frozen handle. `createAgentRuntime({ harness })` takes
 * it in place of an Agent name or spec. The settings resolve exactly like a
 * spec passed directly; the components are installed like the separate
 * runtime options. The functions run in this Node process as trusted code;
 * permissions, workspace trust, and the sandbox apply to what they do
 * through the runtime.
 */

import { HARNESS_KEYS } from "../harness/keys.js";
import { type CodeComponentProvenance, codeComponentId } from "../harness/provenance.js";
import { harnessValue, resolveHarness } from "../harness/resolve.js";
import { HARNESS_NAME, type HarnessSpec, HarnessSpecSchema } from "../harness/spec.js";
import { type DefinedCompactionStrategy, definedCompactionStrategyId } from "./defineCompactionStrategy.js";
import { type DefinedHook, definedHookOf } from "./defineHook.js";
import { type DefinedPermissionStep, definedPermissionStepOf } from "./definePermissionStep.js";
import { type DefinedContextSource, type DefinedPromptSection, definedSectionOf } from "./definePrompt.js";
import { type DefinedTool, definedToolName } from "./defineTool.js";
import { AgentSdkError } from "./errors.js";
import type { AgentRuntimeOptions, HarnessTarget } from "./types.js";

/** Models for side requests, by role: profile ids, like `model.roles` of a spec. */
export interface HarnessModelRoles {
  background?: string;
  think?: string;
  longContext?: string;
  classifier?: string;
  compaction?: string;
  webFetch?: string;
}

export interface HarnessDefinitionInput {
  /** Names the definition in listings and errors: letters, digits, `.`, `_`, `-`, up to 64. Not an Agent in `harnesses`. */
  name: string;
  description?: string;
  /**
   * The Agent this one builds on: a name (`default`, `minimal`, or one in
   * `harnesses`), or another definition, whose settings and components it
   * inherits. Default `default`, or `spec.extends`.
   */
  extends?: string | DefinedHarness;
  /** Harness spec settings over the base, such as `{ tools: { exclude: ["WebSearch"] } }`. */
  spec?: Record<string, unknown>;
  /** Models for side requests; the same as `spec.model.roles`. */
  modelRoles?: HarnessModelRoles;
  tools?: readonly DefinedTool[];
  promptSections?: readonly DefinedPromptSection[];
  contextSources?: readonly DefinedContextSource[];
  compaction?: DefinedCompactionStrategy;
  permissionSteps?: readonly DefinedPermissionStep[];
  hooks?: readonly DefinedHook[];
}

/**
 * A validated definition, to pass in `createAgentRuntime({ harness })` or
 * as `extends` of another definition. Inheritance is already applied:
 * `extends` names the Agent the settings resolve over, `spec` holds every
 * setting the chain of definitions gives, and the component lists hold the
 * inherited components with those of the same name replaced.
 */
export interface DefinedHarness {
  readonly name: string;
  readonly description?: string;
  readonly extends: string;
  readonly spec: Readonly<HarnessSpec>;
  readonly tools: readonly DefinedTool[];
  readonly promptSections: readonly DefinedPromptSection[];
  readonly contextSources: readonly DefinedContextSource[];
  readonly compaction?: DefinedCompactionStrategy;
  readonly permissionSteps: readonly DefinedPermissionStep[];
  readonly hooks: readonly DefinedHook[];
}

const handles = new WeakSet<DefinedHarness>();
/** For each definition, the name of the definition that listed each of its component handles. */
const origins = new WeakMap<DefinedHarness, ReadonlyMap<object, string>>();

const DEFINITION_KEYS = new Set([
  "name",
  "description",
  "extends",
  "spec",
  "modelRoles",
  "tools",
  "promptSections",
  "contextSources",
  "compaction",
  "permissionSteps",
  "hooks",
]);
const MODEL_ROLES = ["background", "think", "longContext", "classifier", "compaction", "webFetch"] as const;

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

function valueAt(spec: unknown, keyPath: string): unknown {
  let current = spec;
  for (const part of keyPath.split(".")) {
    if (!isPlainObject(current)) return undefined;
    current = current[part];
  }
  return current;
}

function setAt(spec: Record<string, unknown>, keyPath: string, value: unknown): void {
  const parts = keyPath.split(".");
  let target = spec;
  for (const part of parts.slice(0, -1)) {
    if (!isPlainObject(target[part])) target[part] = {};
    target = target[part] as Record<string, unknown>;
  }
  target[parts[parts.length - 1]!] = structuredClone(value);
}

/**
 * The spec `child` gives over `parent`, key by key: the same rule a chain of
 * `extends` follows, where the last spec that sets a key wins.
 */
function mergeSpecs(parent: Readonly<HarnessSpec>, child: Readonly<HarnessSpec>): HarnessSpec {
  const merged: Record<string, unknown> = {};
  for (const key of HARNESS_KEYS) {
    const value = valueAt(child, key.path) ?? valueAt(parent, key.path);
    if (value !== undefined) setAt(merged, key.path, value);
  }
  return merged as HarnessSpec;
}

/** Whether the spec sets any Harness key. */
function hasSettings(spec: Readonly<HarnessSpec>): boolean {
  return HARNESS_KEYS.some((key) => valueAt(spec, key.path) !== undefined);
}

/** `inherited` with each entry of `own` replacing the one with the same key, or added after them. */
function overlay<T>(inherited: readonly T[], own: readonly T[], keyOf: (item: T) => string): T[] {
  const result = [...inherited];
  for (const item of own) {
    const index = result.findIndex((other) => keyOf(other) === keyOf(item));
    if (index >= 0) result[index] = item;
    else result.push(item);
  }
  return result;
}

function listOf<T>(
  value: unknown,
  field: string,
  keyOf: (handle: unknown) => string | undefined,
  creator: string,
  problems: string[],
): T[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    problems.push(`${field} must be an array`);
    return [];
  }
  const seen = new Set<string>();
  value.forEach((handle, index) => {
    const key = keyOf(handle);
    if (key === undefined) problems.push(`${field}[${index}] was not created by ${creator}()`);
    else if (seen.has(key)) problems.push(`${field} has "${key}" twice`);
    else seen.add(key);
  });
  return [...value] as T[];
}

const toolKey = (handle: unknown) => definedToolName(handle)?.toLowerCase();
const sectionKey = (kind: "prompt_section" | "context_source") => (handle: unknown) => {
  const section = definedSectionOf(handle);
  return section?.kind === kind ? section.name.toLowerCase() : undefined;
};
const stepKey = (handle: unknown) => definedPermissionStepOf(handle)?.id;
const hookKey = (handle: unknown) => definedHookOf(handle)?.id;

/**
 * Validate a definition and return its handle. Throws an `AgentSdkError` with
 * code `harness` that lists every problem: unknown fields, the name, a spec
 * that is not valid, two bases, a component that its define function did not
 * return, or two components of one kind with the same name.
 *
 * A definition that extends another inherits its settings key by key and
 * its components; a component with the name of an inherited one (a tool, a
 * section or source, a permission step, or a hook id) replaces it in place,
 * and a compaction strategy replaces the inherited one.
 */
export function defineHarness(definition: HarnessDefinitionInput): DefinedHarness {
  // Read every field once: a getter cannot answer differently after validation.
  const raw: Record<string, unknown> = isPlainObject(definition) ? { ...definition } : {};
  const label = typeof raw.name === "string" && raw.name ? `harness "${raw.name}"` : "harness";
  const problems: string[] = [];
  if (!isPlainObject(definition)) problems.push("the definition must be an object");
  for (const key of Object.keys(raw)) {
    if (!DEFINITION_KEYS.has(key)) problems.push(`unknown field "${key}"`);
  }
  if (typeof raw.name !== "string" || !HARNESS_NAME.test(raw.name)) {
    problems.push("name must use letters, digits, ., _, and - (up to 64), starting with a letter or digit");
  }
  if (raw.description !== undefined && typeof raw.description !== "string") problems.push("description must be text");

  let own: HarnessSpec = {};
  if (raw.spec !== undefined) {
    const parsed = HarnessSpecSchema.safeParse(raw.spec);
    if (parsed.success) own = structuredClone(parsed.data);
    else {
      for (const issue of parsed.error.issues) {
        const where = issue.path.join(".");
        problems.push(`spec${where ? `.${where}` : ""}: ${issue.message}`);
      }
    }
  }
  if (raw.modelRoles !== undefined) {
    if (!isPlainObject(raw.modelRoles)) problems.push("modelRoles must be an object of role → profile id");
    else {
      for (const [role, profile] of Object.entries(raw.modelRoles)) {
        if (!(MODEL_ROLES as readonly string[]).includes(role)) {
          problems.push(`modelRoles.${role} is not a role; roles are ${MODEL_ROLES.join(", ")}`);
        } else if (typeof profile !== "string" || !profile.trim()) {
          problems.push(`modelRoles.${role} must be a profile id`);
        } else if (own.model?.roles?.[role as keyof HarnessModelRoles] !== undefined) {
          problems.push(`modelRoles.${role} and spec.model.roles.${role} are both set`);
        } else {
          own.model = { ...own.model, roles: { ...own.model?.roles, [role]: profile.trim() } };
        }
      }
    }
  }

  let parent: DefinedHarness | undefined;
  let base = "default";
  if (raw.extends !== undefined) {
    if (own.extends !== undefined) problems.push("set extends or spec.extends, not both");
    if (typeof raw.extends === "string") {
      if (!HARNESS_NAME.test(raw.extends))
        problems.push(`extends is not an Agent name: ${JSON.stringify(raw.extends)}`);
      else base = raw.extends;
    } else if (raw.extends !== null && typeof raw.extends === "object" && handles.has(raw.extends as DefinedHarness)) {
      parent = raw.extends as DefinedHarness;
      base = parent.extends;
    } else {
      problems.push("extends must be an Agent name or a value defineHarness() returned");
    }
  } else if (own.extends !== undefined) {
    base = own.extends;
  }
  delete own.extends;
  delete own.description;

  const tools = listOf<DefinedTool>(raw.tools, "tools", toolKey, "defineTool", problems);
  const promptSections = listOf<DefinedPromptSection>(
    raw.promptSections,
    "promptSections",
    sectionKey("prompt_section"),
    "definePromptSection",
    problems,
  );
  const contextSources = listOf<DefinedContextSource>(
    raw.contextSources,
    "contextSources",
    sectionKey("context_source"),
    "defineContextSource",
    problems,
  );
  const permissionSteps = listOf<DefinedPermissionStep>(
    raw.permissionSteps,
    "permissionSteps",
    stepKey,
    "definePermissionStep",
    problems,
  );
  const hooks = listOf<DefinedHook>(raw.hooks, "hooks", hookKey, "defineHook", problems);
  if (raw.compaction !== undefined && definedCompactionStrategyId(raw.compaction) === undefined) {
    problems.push("compaction was not created by defineCompactionStrategy()");
  }
  if (problems.length > 0) throw new AgentSdkError("harness", `Invalid ${label}: ${problems.join("; ")}.`);

  const spec = parent ? mergeSpecs(parent.spec, own) : mergeSpecs({}, own);
  const sections = overlay(
    [...(parent?.promptSections ?? []), ...(parent?.contextSources ?? [])] as object[],
    [...promptSections, ...contextSources],
    (handle) => definedSectionOf(handle)!.name.toLowerCase(),
  );
  const merged = {
    tools: overlay(parent?.tools ?? [], tools, (handle) => toolKey(handle)!),
    promptSections: sections.filter(
      (handle) => definedSectionOf(handle)!.kind === "prompt_section",
    ) as DefinedPromptSection[],
    contextSources: sections.filter(
      (handle) => definedSectionOf(handle)!.kind === "context_source",
    ) as DefinedContextSource[],
    permissionSteps: overlay(parent?.permissionSteps ?? [], permissionSteps, (handle) => stepKey(handle)!),
    hooks: overlay(parent?.hooks ?? [], hooks, (handle) => hookKey(handle)!),
  };
  const compaction = (raw.compaction as DefinedCompactionStrategy | undefined) ?? parent?.compaction;
  const description = (raw.description as string | undefined) ?? parent?.description;
  const handle: DefinedHarness = Object.freeze({
    name: raw.name as string,
    ...(description !== undefined ? { description } : {}),
    extends: base,
    spec: deepFreeze(spec),
    tools: Object.freeze(merged.tools),
    promptSections: Object.freeze(merged.promptSections),
    contextSources: Object.freeze(merged.contextSources),
    ...(compaction ? { compaction } : {}),
    permissionSteps: Object.freeze(merged.permissionSteps),
    hooks: Object.freeze(merged.hooks),
  });
  const declared = new Map(parent ? origins.get(parent) : undefined);
  const ownHandles: object[] = [...tools, ...promptSections, ...contextSources, ...permissionSteps, ...hooks];
  if (raw.compaction !== undefined) ownHandles.push(raw.compaction as object);
  for (const component of ownHandles) declared.set(component, handle.name);
  handles.add(handle);
  origins.set(handle, declared);
  return handle;
}

/** @internal Whether `value` is a handle `defineHarness()` returned. */
export function isDefinedHarness(value: unknown): value is DefinedHarness {
  return value !== null && typeof value === "object" && handles.has(value as DefinedHarness);
}

function joinList<T>(fromHarness: readonly T[], fromOptions: readonly T[] | undefined, field: string): T[] {
  if (fromOptions !== undefined && !Array.isArray(fromOptions)) {
    throw new AgentSdkError("invalid_argument", `AgentRuntimeOptions.${field} must be an array.`);
  }
  return [...fromHarness, ...(fromOptions ?? [])];
}

/**
 * @internal The runtime options a definition stands for: the Agent its
 * settings select (the base by name when it has no settings of its own, else
 * the spec over the base), and its components before those the options give
 * directly. When the base keeps only listed tools (`tools.include`), the
 * definition's own tools are added to the list, so they are not left out.
 * Each component is reported with the name of the definition that lists it.
 */
export async function expandDefinedHarness(
  harness: DefinedHarness,
  options: AgentRuntimeOptions,
): Promise<{ options: AgentRuntimeOptions; provenance: CodeComponentProvenance[] }> {
  if (options.compaction !== undefined && harness.compaction !== undefined) {
    throw new AgentSdkError(
      "harness",
      `Both the harness "${harness.name}" and AgentRuntimeOptions.compaction set a compaction strategy; give one.`,
    );
  }
  let spec: HarnessSpec = harness.spec;
  const toolNames = harness.tools.map((handle) => definedToolName(handle)!);
  if (toolNames.length > 0 && spec.tools?.include === undefined) {
    const inherited = await resolveHarness({ cwd: options.cwd, spec: { ...spec, extends: harness.extends } }).catch(
      () => undefined,
    );
    const include = inherited?.values["tools.include"];
    if (include?.source === "harness" && Array.isArray(include.value)) {
      const kept = harnessValue<string[]>(inherited!, "tools.include");
      spec = { ...spec, tools: { ...spec.tools, include: [...kept, ...toolNames.filter((n) => !kept.includes(n))] } };
    }
  }
  const target: HarnessTarget = hasSettings(spec)
    ? { spec: { ...structuredClone(spec), extends: harness.extends } }
    : { name: harness.extends };
  const declared = origins.get(harness);
  const entries: { handle: object; kind: CodeComponentProvenance["kind"]; name: string }[] = [
    ...harness.tools.map((handle) => ({ handle, kind: "tool" as const, name: definedToolName(handle)! })),
    ...[...harness.promptSections, ...harness.contextSources].map((handle) => ({
      handle,
      ...definedSectionOf(handle)!,
    })),
    ...(harness.compaction
      ? [
          {
            handle: harness.compaction,
            kind: "compaction_strategy" as const,
            name: definedCompactionStrategyId(harness.compaction)!,
          },
        ]
      : []),
    ...harness.permissionSteps.map((handle) => ({
      handle,
      kind: "permission_step" as const,
      name: definedPermissionStepOf(handle)!.id,
    })),
    ...harness.hooks.map((handle) => ({ handle, kind: "hook" as const, name: definedHookOf(handle)!.id })),
  ];
  const provenance: CodeComponentProvenance[] = entries.map(({ handle, kind, name }) => ({
    id: codeComponentId[kind](name),
    kind,
    name,
    source: "sdk",
    harness: declared?.get(handle) ?? harness.name,
  }));
  return {
    options: {
      ...options,
      harness: target,
      tools: joinList(harness.tools, options.tools, "tools"),
      promptSections: joinList(harness.promptSections, options.promptSections, "promptSections"),
      contextSources: joinList(harness.contextSources, options.contextSources, "contextSources"),
      ...(harness.compaction ? { compaction: harness.compaction } : {}),
      permissionSteps: joinList(harness.permissionSteps, options.permissionSteps, "permissionSteps"),
      hooks: joinList(harness.hooks, options.hooks, "hooks"),
    },
    provenance,
  };
}

/** @internal The provenance of the components the runtime options give directly. */
export function directComponents(options: AgentRuntimeOptions): CodeComponentProvenance[] {
  const list = <T>(value: readonly T[] | undefined): readonly T[] => (Array.isArray(value) ? value : []);
  const entries: { kind: CodeComponentProvenance["kind"]; name: string | undefined }[] = [
    ...list(options.tools).map((handle) => ({ kind: "tool" as const, name: definedToolName(handle) })),
    ...list(options.promptSections).map((handle) => ({
      kind: "prompt_section" as const,
      name: definedSectionOf(handle)?.name,
    })),
    ...list(options.contextSources).map((handle) => ({
      kind: "context_source" as const,
      name: definedSectionOf(handle)?.name,
    })),
    ...(options.compaction
      ? [{ kind: "compaction_strategy" as const, name: definedCompactionStrategyId(options.compaction) }]
      : []),
    ...list(options.permissionSteps).map((handle) => ({
      kind: "permission_step" as const,
      name: definedPermissionStepOf(handle)?.id,
    })),
    ...list(options.hooks).map((handle) => ({ kind: "hook" as const, name: definedHookOf(handle)?.id })),
  ];
  return entries
    .filter((entry): entry is { kind: CodeComponentProvenance["kind"]; name: string } => entry.name !== undefined)
    .map(({ kind, name }) => ({ id: codeComponentId[kind](name), kind, name, source: "sdk" }));
}
