/**
 * Where each code component of a runtime comes from: an SDK caller (directly
 * or through `defineHarness`) or a plugin's extension entry. Code components
 * are tools, prompt sections, context sources, a compaction strategy,
 * permission steps, and lifecycle hooks given as functions rather than
 * settings. Listings (`harness show`, `/harness`, the inventory) read this to
 * explain why a component is there.
 */

import { defineRuntimeState } from "../state/runtimeScope.js";

export type CodeComponentKind =
  | "tool"
  | "prompt_section"
  | "context_source"
  | "compaction_strategy"
  | "permission_step"
  | "hook";

export interface CodeComponentProvenance {
  /** Component id, such as `tool:Lookup` or `hook:audit`. */
  id: string;
  kind: CodeComponentKind;
  /** The name the runtime uses: a plugin's components carry the plugin's namespace. */
  name: string;
  source: "sdk" | "plugin";
  /** The `defineHarness()` definition that brought it, for an SDK component. */
  harness?: string;
  /** The plugin whose extension entry provides it. */
  pluginId?: string;
  /** The plugin's extension entry file. */
  path?: string;
  /** SHA-256 (first 16 hex digits) of the extension entry file as loaded. */
  hash?: string;
  description?: string;
  /** For a hook: the event it observes. */
  event?: string;
}

export const codeComponentId = {
  tool: (name: string) => `tool:${name}`,
  prompt_section: (name: string) => `prompt_section:${name}`,
  context_source: (name: string) => `context_source:${name}`,
  compaction_strategy: (name: string) => `compaction_strategy:${name}`,
  permission_step: (name: string) => `permission_step:${name}`,
  hook: (name: string) => `lifecycle_hook:${name}`,
} satisfies Record<CodeComponentKind, (name: string) => string>;

const state = defineRuntimeState("codeComponentProvenance", () => ({
  sdk: [] as readonly CodeComponentProvenance[],
  plugin: [] as readonly CodeComponentProvenance[],
}));

/** Record the SDK caller's components, once, when the runtime is created. */
export function recordSdkComponents(components: readonly CodeComponentProvenance[]): void {
  state().sdk = Object.freeze(components.map((component) => Object.freeze({ ...component })));
}

/** Replace the components of plugin extensions. */
export function recordPluginComponents(components: readonly CodeComponentProvenance[]): void {
  state().plugin = Object.freeze(components.map((component) => Object.freeze({ ...component })));
}

/** Every code component of the runtime in scope: the SDK caller's first, then the plugins'. */
export function codeComponents(): readonly CodeComponentProvenance[] {
  const current = state();
  return [...current.sdk, ...current.plugin];
}

/** The provenance of one component by kind and runtime name. */
export function codeComponentOf(kind: CodeComponentKind, name: string): CodeComponentProvenance | undefined {
  return codeComponents().find((component) => component.kind === kind && component.name === name);
}
