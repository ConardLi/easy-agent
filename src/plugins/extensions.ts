/**
 * Code components from plugins.
 *
 * A plugin's `extensions` entry is an ESM module whose default export is a
 * function. The runtime calls it with the define functions of the SDK and an
 * abort signal, and it returns the plugin's components of fixed kinds:
 * tools, prompt sections, context sources, a compaction strategy, permission
 * steps, and lifecycle hooks. The module runs in this process with its
 * privileges, so it loads only in a trusted workspace, for a plugin the
 * user enabled where it is trusted, and when the runtime's Agent keeps the
 * plugin. What the components do still goes through the runtime: tool calls
 * get permission checks and the sandbox, sub-agents keep only the tools
 * their definition lists, and an allow from a permission step cannot pass
 * the boundaries of `boundaryFor()`.
 *
 * Names: every component is named under its plugin, `<plugin>:<id>`, except
 * tools, which model APIs restrict to letters, digits, `_`, and `-`:
 * `<plugin>__<name>`. A reference (`after`, a permission step position) to a
 * name of the plugin's own components may leave out the prefix; a reference
 * to another plugin's component uses its full name and needs that plugin in
 * `requires`.
 *
 * Order: the SDK caller's components come first; plugins follow in
 * discovery order (installed plugins by id, then `--plugin-dir`), each after
 * the plugins it requires. One plugin's components register together or not
 * at all: a load error, an invalid result, a name another component has, or
 * a missing requirement leaves out all of them and is reported as a plugin
 * error. At most one plugin provides a compaction strategy; the SDK caller's
 * strategy takes precedence over it.
 *
 * Lifetime: the components of a refresh replace the previous ones in one
 * step. A plugin whose entry file is unchanged (same hash) keeps its loaded
 * components; one that changed, was disabled, or failed is unloaded: its
 * signal aborts and its `dispose` runs. Disposing the runtime unloads every
 * plugin.
 */

import { pathToFileURL } from "node:url";
import {
  type CodeSection,
  codeSectionProblems,
  sdkCodeSections,
  setPluginCodeSections,
} from "../context/codeSections.js";
import { type CompactionStrategy, setPluginCompactionStrategy } from "../context/compactionStrategy.js";
import { pluginOffByAgent } from "../harness/resources.js";
import {
  type CodeComponentKind,
  type CodeComponentProvenance,
  codeComponentId,
  recordPluginComponents,
} from "../harness/provenance.js";
import { type RuntimeLifecycleHook, setPluginLifecycleHooks } from "../hooks/lifecycle.js";
import {
  type CustomPermissionStep,
  type PermissionStepPosition,
  sdkPermissionSteps,
  setPluginPermissionSteps,
} from "../permissions/customSteps.js";
import {
  buildDefinedCompactionStrategy,
  type DefinedCompactionStrategy,
  defineCompactionStrategy,
  definedCompactionStrategyId,
} from "../sdk/defineCompactionStrategy.js";
import { buildDefinedHook, type DefinedHook, defineHook, definedHookOf } from "../sdk/defineHook.js";
import {
  buildDefinedPermissionStep,
  type DefinedPermissionStep,
  definePermissionStep,
  definedPermissionStepOf,
  permissionStepListProblems,
} from "../sdk/definePermissionStep.js";
import {
  buildDefinedSection,
  CODE_SECTION_ANCHORS,
  type DefinedContextSource,
  type DefinedPromptSection,
  defineContextSource,
  definedSectionOf,
  definePromptSection,
} from "../sdk/definePrompt.js";
import { buildDefinedTool, type DefinedTool, defineTool, definedToolName } from "../sdk/defineTool.js";
import { currentRuntimeScope, defineRuntimeState } from "../state/runtimeScope.js";
import type { Tool } from "../tools/Tool.js";
import { sdkTools, setPluginTools, toolNameProblems } from "../tools/index.js";
import { logWarn } from "../utils/log.js";
import type { LoadedPlugin } from "./loadedTypes.js";
import type { PluginError } from "./schemas.js";

/** What a plugin's extension function receives. */
export interface PluginExtensionApi {
  readonly plugin: { readonly id: string; readonly name: string; readonly root: string; readonly dataDir: string };
  /** Aborted when the plugin's components are unloaded: reload with a changed entry, disable, or runtime disposal. */
  readonly signal: AbortSignal;
  readonly defineTool: typeof defineTool;
  readonly definePromptSection: typeof definePromptSection;
  readonly defineContextSource: typeof defineContextSource;
  readonly defineCompactionStrategy: typeof defineCompactionStrategy;
  readonly definePermissionStep: typeof definePermissionStep;
  readonly defineHook: typeof defineHook;
}

/** What a plugin's extension function returns: its components, each kind optional. */
export interface PluginExtensionComponents {
  tools?: readonly DefinedTool[];
  promptSections?: readonly DefinedPromptSection[];
  contextSources?: readonly DefinedContextSource[];
  compaction?: DefinedCompactionStrategy;
  permissionSteps?: readonly DefinedPermissionStep[];
  hooks?: readonly DefinedHook[];
  /** Runs when the components are unloaded, after `signal` aborts; release what the function opened. */
  dispose?: () => void | Promise<void>;
}

/** How a plugin's extension components stand in this runtime. */
export interface PluginExtensionStatus {
  entry: string;
  hash: string;
  loaded: boolean;
  /** Why they are not loaded. */
  reason?: string;
  /** Component ids, when loaded. */
  components: string[];
}

interface LoadedExtension {
  pluginId: string;
  name: string;
  entry: string;
  hash: string;
  requires: readonly string[];
  controller: AbortController;
  dispose?: () => unknown;
  tools: Tool[];
  sections: CodeSection[];
  steps: CustomPermissionStep[];
  hooks: (RuntimeLifecycleHook & { pluginId: string })[];
  compaction: (CompactionStrategy & { pluginId: string }) | null;
  provenance: CodeComponentProvenance[];
}

const RESULT_KEYS = new Set([
  "tools",
  "promptSections",
  "contextSources",
  "compaction",
  "permissionSteps",
  "hooks",
  "dispose",
]);
/** How long importing the entry and running its function may take. */
const LOAD_TIMEOUT_MS = 10_000;
/** How long a plugin's `dispose` may take. */
const DISPOSE_TIMEOUT_MS = 5_000;
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;

const state = defineRuntimeState(
  "pluginExtensions",
  () => ({
    loaded: [] as LoadedExtension[],
    status: new Map<string, PluginExtensionStatus>(),
    /** Unloads still running, awaited on disposal. */
    unloading: new Set<Promise<void>>(),
  }),
  async (value) => {
    await Promise.allSettled([...value.loaded.map(unload), ...value.unloading]);
    value.loaded = [];
  },
);

/** The extension status of each plugin that has an extension entry, by plugin id. */
export function pluginExtensionStatus(): ReadonlyMap<string, PluginExtensionStatus> {
  return state().status;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

async function withTimeout<T>(work: Promise<T>, ms: number, what: string, controller?: AbortController): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller?.abort(new Error(`${what} timed out`));
      reject(new Error(`${what} took longer than ${ms} ms`));
    }, ms);
    timer.unref?.();
  });
  work.catch(() => {});
  try {
    return await Promise.race([work, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

async function unload(extension: LoadedExtension): Promise<void> {
  extension.controller.abort(new Error(`the extensions of ${extension.pluginId} were unloaded`));
  if (!extension.dispose) return;
  try {
    await withTimeout(
      Promise.resolve().then(() => extension.dispose!()),
      DISPOSE_TIMEOUT_MS,
      `dispose of ${extension.pluginId}`,
    );
  } catch (error) {
    logWarn(`Plugin ${extension.pluginId}: dispose failed: ${message(error)}`);
  }
}

// ─── Loading one plugin ────────────────────────────────────────────────

/**
 * Import a plugin's entry, run its function, and build its components under
 * the plugin's names. Throws with every problem; nothing stays loaded then.
 */
async function loadExtension(plugin: LoadedPlugin): Promise<LoadedExtension> {
  const { entry, hash, requires } = plugin.extensions!;
  const prefix = plugin.name;
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, currentRuntimeScope().signal]);
  let dispose: (() => unknown) | undefined;
  try {
    // The hash in the URL loads a changed entry as a new module; an unchanged one is reused.
    const module = (await withTimeout(
      import(`${pathToFileURL(entry).href}?v=${hash}`),
      LOAD_TIMEOUT_MS,
      "importing the entry",
      controller,
    )) as { default?: unknown };
    if (typeof module.default !== "function") {
      throw new Error("the entry's default export must be a function that returns the plugin's components");
    }
    const factory = module.default as (api: PluginExtensionApi) => unknown;
    const api: PluginExtensionApi = Object.freeze({
      plugin: Object.freeze({ id: plugin.pluginId, name: plugin.name, root: plugin.root, dataDir: plugin.dataDir }),
      signal,
      defineTool,
      definePromptSection,
      defineContextSource,
      defineCompactionStrategy,
      definePermissionStep,
      defineHook,
    });
    const returned = await withTimeout(
      Promise.resolve().then(() => factory(api)),
      LOAD_TIMEOUT_MS,
      "the extension function",
      controller,
    );
    if (!isPlainObject(returned)) throw new Error("the extension function must return an object of components");
    const raw = { ...returned };
    if (raw.dispose !== undefined) {
      if (typeof raw.dispose !== "function") throw new Error("dispose must be a function");
      dispose = raw.dispose as () => unknown;
    }
    const built = buildComponents(plugin, prefix, requires, raw, signal);
    return {
      pluginId: plugin.pluginId,
      name: plugin.name,
      entry,
      hash,
      requires,
      controller,
      ...(dispose ? { dispose } : {}),
      ...built,
    };
  } catch (error) {
    await unload({ pluginId: plugin.pluginId, controller, ...(dispose ? { dispose } : {}) } as LoadedExtension);
    throw error;
  }
}

function buildComponents(
  plugin: LoadedPlugin,
  prefix: string,
  requires: readonly string[],
  raw: Record<string, unknown>,
  signal: AbortSignal,
): Pick<LoadedExtension, "tools" | "sections" | "steps" | "hooks" | "compaction" | "provenance"> {
  const problems: string[] = [];
  for (const key of Object.keys(raw)) {
    if (!RESULT_KEYS.has(key)) problems.push(`unknown component kind "${key}"`);
  }
  const list = (field: string): unknown[] => {
    const value = raw[field];
    if (value === undefined) return [];
    if (!Array.isArray(value)) {
      problems.push(`${field} must be an array`);
      return [];
    }
    return [...value];
  };
  const toolHandles = list("tools");
  const sectionHandles = [
    ...list("promptSections").map((handle) => ({ handle, kind: "prompt_section" as const, field: "promptSections" })),
    ...list("contextSources").map((handle) => ({ handle, kind: "context_source" as const, field: "contextSources" })),
  ];
  const stepHandles = list("permissionSteps");
  const hookHandles = list("hooks");

  const localSections = new Set(sectionHandles.map(({ handle }) => definedSectionOf(handle)?.name).filter(Boolean));
  const localSteps = new Set(stepHandles.map((handle) => definedPermissionStepOf(handle)?.id).filter(Boolean));
  /** A reference from this plugin's component to `target`, under the name the runtime uses. */
  const reference = (target: string, local: ReadonlySet<unknown>, where: string): string => {
    if (local.has(target)) return `${prefix}:${target}`;
    const separator = target.indexOf(":");
    if (separator <= 0) return target;
    const owner = target.slice(0, separator);
    if (owner !== prefix && !requires.includes(owner)) {
      problems.push(`${where} names ${target} of the plugin "${owner}", which this plugin does not list in requires`);
    }
    return target;
  };
  const warn = (text: string) => logWarn(`Plugin ${plugin.pluginId}: ${text}`);
  const provenance: CodeComponentProvenance[] = [];
  const record = (kind: CodeComponentKind, name: string, description?: string, event?: string) =>
    provenance.push({
      id: codeComponentId[kind](name),
      kind,
      name,
      source: "plugin",
      pluginId: plugin.pluginId,
      path: plugin.extensions!.entry,
      hash: plugin.extensions!.hash,
      ...(description ? { description } : {}),
      ...(event ? { event } : {}),
    });

  const seen = (kind: string) => {
    const names = new Set<string>();
    return (name: string, where: string): boolean => {
      if (names.has(name.toLowerCase())) {
        problems.push(`${where}: two ${kind} are named "${name}"`);
        return false;
      }
      names.add(name.toLowerCase());
      return true;
    };
  };

  const tools: Tool[] = [];
  const toolSeen = seen("tools");
  toolHandles.forEach((handle, index) => {
    const local = definedToolName(handle);
    if (local === undefined) {
      problems.push(`tools[${index}] was not created by defineTool()`);
      return;
    }
    const name = `${prefix}__${local}`;
    if (!TOOL_NAME.test(name)) {
      problems.push(`tool "${local}" becomes "${name}", which is not a valid tool name (at most 64 characters)`);
      return;
    }
    if (!toolSeen(name, `tools[${index}]`)) return;
    tools.push(
      buildDefinedTool(handle, {
        name,
        logger: { warn, error: warn },
        signal,
      })!,
    );
    record("tool", name, (handle as { description?: string }).description);
  });

  const sections: CodeSection[] = [];
  const sectionSeen = seen("prompt sections or context sources");
  sectionHandles.forEach(({ handle, kind, field }, index) => {
    const defined = definedSectionOf(handle);
    if (!defined || defined.kind !== kind) {
      problems.push(
        `${field}[${index}] was not created by ${kind === "prompt_section" ? "definePromptSection" : "defineContextSource"}()`,
      );
      return;
    }
    const name = `${prefix}:${defined.name}`;
    if (!sectionSeen(name, `${field}[${index}]`)) return;
    const after =
      defined.after === undefined ? undefined : reference(defined.after, localSections, `${field}[${index}].after`);
    const section = buildDefinedSection(handle, kind, { name, after, warn, pluginId: plugin.pluginId })!;
    sections.push(section);
    record(kind, name, section.description);
  });

  const steps: CustomPermissionStep[] = [];
  const stepSeen = seen("permission steps");
  stepHandles.forEach((handle, index) => {
    const defined = definedPermissionStepOf(handle);
    if (!defined) {
      problems.push(`permissionSteps[${index}] was not created by definePermissionStep()`);
      return;
    }
    const id = `${prefix}:${defined.id}`;
    if (!stepSeen(id, `permissionSteps[${index}]`)) return;
    const position: PermissionStepPosition =
      "replace" in defined.position
        ? { replace: defined.position.replace }
        : "before" in defined.position
          ? { before: reference(defined.position.before, localSteps, `permissionSteps[${index}].before`) }
          : { after: reference(defined.position.after, localSteps, `permissionSteps[${index}].after`) };
    const step = buildDefinedPermissionStep(handle, { id, position, pluginId: plugin.pluginId })!;
    steps.push(step);
    record("permission_step", id, step.description);
  });

  const hooks: (RuntimeLifecycleHook & { pluginId: string })[] = [];
  const hookSeen = seen("hooks");
  hookHandles.forEach((handle, index) => {
    const defined = definedHookOf(handle);
    if (!defined) {
      problems.push(`hooks[${index}] was not created by defineHook()`);
      return;
    }
    const id = `${prefix}:${defined.id}`;
    if (!hookSeen(id, `hooks[${index}]`)) return;
    hooks.push(Object.freeze({ ...buildDefinedHook(handle, { id, signal })!, pluginId: plugin.pluginId }));
    record("hook", id, undefined, defined.event);
  });

  let compaction: LoadedExtension["compaction"] = null;
  if (raw.compaction !== undefined) {
    const local = definedCompactionStrategyId(raw.compaction);
    if (local === undefined) problems.push("compaction was not created by defineCompactionStrategy()");
    else {
      const id = `${prefix}:${local}`;
      const strategy = buildDefinedCompactionStrategy(raw.compaction, id)!;
      compaction = { id: strategy.id, run: (input) => strategy.run(input), pluginId: plugin.pluginId };
      record("compaction_strategy", id, (raw.compaction as { description?: string }).description);
    }
  }
  if (problems.length > 0) throw new Error(problems.join("; "));
  return { tools, sections, steps, hooks, compaction, provenance };
}

// ─── Composing a refresh ───────────────────────────────────────────────

/** Plugins in load order: discovery order, each after the plugins it requires. Problems name the left-out ones. */
function loadOrder(plugins: readonly LoadedPlugin[]): { ordered: LoadedPlugin[]; problems: Map<string, string> } {
  const byName = new Map(plugins.map((plugin) => [plugin.name, plugin]));
  const ordered: LoadedPlugin[] = [];
  const problems = new Map<string, string>();
  const marks = new Map<string, "visiting" | "done">();
  const visit = (plugin: LoadedPlugin, path: string[]): boolean => {
    const mark = marks.get(plugin.name);
    if (mark === "done") return !problems.has(plugin.pluginId);
    if (mark === "visiting") {
      problems.set(plugin.pluginId, `requires form a cycle: ${[...path, plugin.name].join(" → ")}`);
      return false;
    }
    marks.set(plugin.name, "visiting");
    let ok = true;
    for (const name of plugin.extensions!.requires) {
      const required = byName.get(name);
      if (!required) {
        problems.set(plugin.pluginId, `requires "${name}", whose extensions are not available`);
        ok = false;
        break;
      }
      if (!visit(required, [...path, plugin.name])) {
        if (!problems.has(plugin.pluginId)) {
          problems.set(plugin.pluginId, `requires "${name}", whose extensions did not load`);
        }
        ok = false;
        break;
      }
    }
    marks.set(plugin.name, "done");
    if (ok) ordered.push(plugin);
    return ok;
  };
  for (const plugin of plugins) visit(plugin, []);
  return { ordered, problems };
}

const sameEntry = (extension: LoadedExtension, plugin: LoadedPlugin): boolean =>
  extension.pluginId === plugin.pluginId &&
  extension.entry === plugin.extensions!.entry &&
  extension.hash === plugin.extensions!.hash &&
  extension.requires.join("\u0000") === plugin.extensions!.requires.join("\u0000");

/** A prepared set of plugin components: commit it with the rest of a refresh, or discard it. */
export interface PreparedExtensions {
  errors: PluginError[];
  /** Install the components in place of the previous ones, and unload the previous ones not kept. */
  commit(): void;
  /** Unload what this preparation loaded; the previous components stay. */
  discard(): Promise<void>;
}

/**
 * Load the extensions of `plugins` for a refresh, without installing them.
 * `trusted` tells whether a plugin's executable parts may run here.
 */
export async function prepareExtensions(
  plugins: readonly LoadedPlugin[],
  trusted: (pluginId: string) => boolean,
  workspaceTrusted: boolean,
): Promise<PreparedExtensions> {
  const owner = state();
  const previous = owner.loaded;
  const status = new Map<string, PluginExtensionStatus>();
  const errors: PluginError[] = [];
  const fail = (plugin: LoadedPlugin, reason: string) => {
    status.set(plugin.pluginId, {
      entry: plugin.extensions!.entry,
      hash: plugin.extensions!.hash,
      loaded: false,
      reason,
      components: [],
    });
    errors.push({ pluginId: plugin.pluginId, scope: "extensions", message: reason });
  };

  const eligible: LoadedPlugin[] = [];
  for (const plugin of plugins) {
    if (!plugin.extensions) continue;
    const skip = !workspaceTrusted
      ? "Extensions do not load in an untrusted workspace."
      : !trusted(plugin.pluginId)
        ? "Extensions do not load for a plugin enabled where it is not trusted."
        : pluginOffByAgent(plugin.pluginId);
    if (skip) {
      status.set(plugin.pluginId, {
        entry: plugin.extensions.entry,
        hash: plugin.extensions.hash,
        loaded: false,
        reason: skip,
        components: [],
      });
      continue;
    }
    eligible.push(plugin);
  }

  const { ordered, problems } = loadOrder(eligible);
  for (const plugin of eligible) {
    const problem = problems.get(plugin.pluginId);
    if (problem) fail(plugin, problem);
  }

  const created: LoadedExtension[] = [];
  const accepted: LoadedExtension[] = [];
  const acceptedNames = new Set<string>();
  const sdkStepList = sdkPermissionSteps();
  for (const plugin of ordered) {
    const missing = plugin.extensions!.requires.find((name) => !acceptedNames.has(name));
    if (missing) {
      fail(plugin, `requires "${missing}", whose extensions did not load`);
      continue;
    }
    let extension = previous.find((candidate) => sameEntry(candidate, plugin));
    if (!extension) {
      try {
        extension = await loadExtension(plugin);
      } catch (error) {
        fail(plugin, `Extensions not loaded: ${message(error)}`);
        continue;
      }
      created.push(extension);
    }
    const conflicts = [
      ...toolNameProblems(extension.tools, [...sdkTools(), ...accepted.flatMap((other) => other.tools)]),
      ...codeSectionProblems(
        [...sdkCodeSections(), ...accepted.flatMap((other) => other.sections), ...extension.sections],
        CODE_SECTION_ANCHORS,
      ),
      ...permissionStepListProblems([...sdkStepList, ...accepted.flatMap((other) => other.steps), ...extension.steps]),
    ];
    const otherStrategy = accepted.find((other) => other.compaction);
    if (extension.compaction && otherStrategy) {
      conflicts.push(
        `the plugin ${otherStrategy.pluginId} already provides a compaction strategy; one plugin at a time may`,
      );
    }
    if (conflicts.length > 0) {
      fail(plugin, `Extensions not loaded: ${conflicts.join("; ")}`);
      continue;
    }
    accepted.push(extension);
    acceptedNames.add(plugin.name);
    status.set(plugin.pluginId, {
      entry: extension.entry,
      hash: extension.hash,
      loaded: true,
      components: extension.provenance.map((component) => component.id),
    });
  }

  let settled = false;
  return {
    errors,
    commit() {
      if (settled) return;
      settled = true;
      const owners = new Map<string, string>();
      for (const extension of accepted) {
        for (const tool of extension.tools) owners.set(tool.name, extension.pluginId);
      }
      setPluginTools(
        accepted.flatMap((extension) => extension.tools),
        owners,
      );
      setPluginCodeSections(accepted.flatMap((extension) => extension.sections));
      setPluginPermissionSteps(accepted.flatMap((extension) => extension.steps));
      setPluginLifecycleHooks(
        accepted.flatMap((extension) => extension.hooks),
        { warn: logWarn },
      );
      setPluginCompactionStrategy(accepted.find((extension) => extension.compaction)?.compaction ?? null);
      recordPluginComponents(accepted.flatMap((extension) => extension.provenance));
      owner.loaded = accepted;
      owner.status = status;
      for (const extension of [...previous, ...created]) {
        if (accepted.includes(extension)) continue;
        const pending = unload(extension);
        owner.unloading.add(pending);
        void pending.finally(() => owner.unloading.delete(pending));
      }
    },
    async discard() {
      if (settled) return;
      settled = true;
      await Promise.allSettled(created.map(unload));
    },
  };
}
