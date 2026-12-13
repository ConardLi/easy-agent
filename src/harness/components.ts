/**
 * Component ids: one naming scheme for every part of a Harness.
 *
 * The formats are the ones `runtime/inventory` already returns (skills,
 * commands, sub-agents, output styles, MCP servers, plugins, hooks, rule
 * files, tools); this module adds built-in prompt sections and context
 * sources. Ids are stable: they depend only on names, sources, and paths, so
 * they stay the same across restarts of the same workspace.
 */

import type { SettingSource } from "../config/sources.js";
import { codeSectionSettings, codeSections } from "../context/codeSections.js";
import {
  activeCompactionStrategy,
  pluginCompactionStrategy,
  sdkCompactionStrategy,
} from "../context/compactionStrategy.js";
import { pluginLifecycleHooks, sdkLifecycleHooks } from "../hooks/lifecycle.js";
import { getRegisteredTools, isSdkTool, pluginToolOwner } from "../tools/index.js";
import type { Tool } from "../tools/Tool.js";
import { listPermissionSteps } from "../permissions/steps.js";
import type { PermissionMode } from "../permissions/types.js";
import { activeHarness } from "./active.js";
import {
  addedPromptSections,
  CONTEXT_SOURCES,
  contextSourceOffReason,
  DYNAMIC_SECTIONS,
  promptSectionOffReason,
  promptSectionReplacement,
  promptSectionSettings,
} from "./prompt.js";
import type { ResolvedHarness } from "./resolve.js";
import { type CodeComponentKind, codeComponentId, codeComponentOf } from "./provenance.js";
import { pluginOffByAgent } from "./resources.js";
import { selectionOffReason } from "./selection.js";

export { CONTEXT_SOURCES };

/** Where a component comes from: built in, a settings layer (`flag` is the command line), a plugin, or an SDK caller. */
export type HarnessComponentSource = "built-in" | SettingSource | "plugin" | "sdk";

export const componentId = {
  tool: (name: string) => `tool:${name}`,
  promptSection: (name: string) => `prompt_section:${name}`,
  contextSource: (name: string) => `context_source:${name}`,
  skill: (source: string, name: string) => `skill:${source}:${name}`,
  command: (source: string, name: string) => `command:${source}:${name}`,
  agent: (source: string, name: string) => `agent:${source}:${name}`,
  outputStyle: (source: string, name: string) => `output_style:${source}:${name}`,
  mcpServer: (name: string) => `mcp_server:${name}`,
  plugin: (pluginId: string) => `plugin:${pluginId}`,
  /** Hooks have no names; the inventory appends an index per prefix. */
  hookPrefix: (source: string, event: string) => `hook:${source}:${event}`,
  pluginHookPrefix: (pluginId: string, event: string) => `hook:plugin:${pluginId}:${event}`,
  rule: (filePath: string) => `rule:${filePath}`,
  permissionStep: (name: string) => `permission_step:${name}`,
  memoryRule: () => "rule:memory",
} as const;

export type BuiltInComponentKind =
  | "tool"
  | "prompt_section"
  | "context_source"
  | "permission_step"
  | "compaction_strategy"
  | "hook";

export interface BuiltInComponent {
  id: string;
  kind: BuiltInComponentKind;
  name: string;
  /**
   * `harness` for a prompt section the Agent adds; `sdk` for a component the
   * SDK caller defined; `plugin` for one a plugin's extension entry provides.
   */
  source: "built-in" | "harness" | "sdk" | "plugin";
  /** For a component the SDK caller defined with `defineHarness()`: that definition's name. */
  harness?: string;
  /** For a component of a plugin extension: the plugin, its extension entry, and the entry's hash. */
  pluginId?: string;
  path?: string;
  hash?: string;
  /** For a hook: the event it observes. */
  event?: string;
  enabled: boolean;
  reason?: string;
  description: string;
  /** Where the text comes from when the Agent replaces a prompt section's built-in text, or adds the section. */
  replacedBy?: string;
  /** The Harness key that turns it on or off, when there is one. */
  specKey?: string;
  /** For a section or source the SDK caller defined: the section it follows, after the Agent's settings. */
  after?: string;
  /** For a section or source the SDK caller defined: when it is evaluated, and its size limit. */
  evaluation?: "session" | "turn";
  maxChars?: number;
  /** For a permission step: its index in each mode's evaluation order. */
  order?: Partial<Record<PermissionMode, number>>;
}

/** Built-in prompt sections in built-in order: the static block first, then the dynamic sections. */
export const PROMPT_SECTIONS: readonly { name: string; block: "static" | "dynamic"; description: string }[] = [
  { name: "identity", block: "static", description: "Who the agent is and the file-tool boundary." },
  {
    name: "instructions",
    block: "static",
    description: "Coding instructions; an output style can leave them out.",
  },
  ...Object.entries(DYNAMIC_SECTIONS).map(([name, description]) => ({ name, block: "dynamic" as const, description })),
];

/** Why a registered tool is off for `resolved`, or undefined when the session can use it. */
export function toolOffReason(tool: Tool, resolved: ResolvedHarness): string | undefined {
  return (
    selectionOffReason(resolved, "tools", tool.name) ??
    (tool.isEnabled() ? undefined : "Turned off by its feature setting or not available on this platform.")
  );
}

/**
 * Built-in and SDK-defined tools (MCP tools excluded), prompt sections (with the ones the
 * Agent adds), context sources, each on or off for `resolved`, and the permission
 * steps of the runtime in scope with their order per mode. A prompt
 * section that is on can still be empty when it has nothing to show, such as
 * the team section without a team.
 */
export function listBuiltInComponents(resolved: ResolvedHarness = activeHarness()): BuiltInComponent[] {
  const tools = getRegisteredTools()
    .filter((tool) => !tool.isMcp)
    .map((tool): BuiltInComponent => {
      const owner = pluginToolOwner(tool.name);
      const reason = pluginOffByAgent(owner, resolved) ?? toolOffReason(tool, resolved);
      return {
        id: componentId.tool(tool.name),
        kind: "tool",
        name: tool.name,
        source: owner ? "plugin" : isSdkTool(tool.name) ? "sdk" : "built-in",
        ...provenanceOf("tool", tool.name),
        enabled: !reason,
        ...(reason ? { reason } : {}),
        description:
          tool.description
            .trim()
            .split(/\n\s*\n/)[0]
            ?.replace(/\s+/g, " ") ?? "",
        specKey: "tools.include",
      };
    });
  const sections = PROMPT_SECTIONS.map((section): BuiltInComponent => {
    const reason = section.name === "instructions" ? undefined : promptSectionOffReason(resolved, section.name);
    const replacedBy = reason ? undefined : promptSectionReplacement(resolved, section.name);
    return {
      id: componentId.promptSection(section.name),
      kind: "prompt_section",
      name: section.name,
      source: "built-in",
      enabled: !reason,
      ...(reason ? { reason } : {}),
      description: section.description,
      ...(replacedBy ? { replacedBy } : {}),
      ...(section.name === "instructions"
        ? {}
        : { specKey: section.name === "identity" ? "prompt.identity" : "prompt.sections" }),
    };
  });
  const added = addedPromptSections(resolved).map(
    (section): BuiltInComponent => ({
      id: componentId.promptSection(section.name),
      kind: "prompt_section",
      name: section.name,
      source: "harness",
      enabled: true,
      description: `Added by the Agent (${section.text.length} chars).`,
      replacedBy: promptSectionReplacement(resolved, section.name)!,
      specKey: "prompt.sections",
    }),
  );
  const contextSources = CONTEXT_SOURCES.map((source): BuiltInComponent => {
    const reason = contextSourceOffReason(resolved, source.name);
    return {
      id: componentId.contextSource(source.name),
      kind: "context_source",
      name: source.name,
      source: "built-in",
      enabled: !reason,
      ...(reason ? { reason } : {}),
      description: source.description,
      specKey: source.specKey,
    };
  });
  // Sections and sources the SDK caller defined; prompt.sections applies to them by name.
  const placement = codeSectionSettings(promptSectionSettings(resolved));
  const code = codeSections().map((section): BuiltInComponent => {
    const reason = pluginOffByAgent(section.pluginId, resolved) ?? promptSectionOffReason(resolved, section.name);
    const replacedBy = reason ? undefined : promptSectionReplacement(resolved, section.name);
    const setting = placement[section.name];
    const after = typeof setting === "object" ? setting.after : undefined;
    return {
      id: `${section.kind}:${section.name}`,
      kind: section.kind,
      name: section.name,
      source: section.pluginId ? "plugin" : "sdk",
      ...provenanceOf(section.kind, section.name),
      enabled: !reason,
      ...(reason ? { reason } : {}),
      description: section.description,
      ...(replacedBy ? { replacedBy } : {}),
      specKey: "prompt.sections",
      ...(after ? { after } : {}),
      evaluation: section.evaluation,
      maxChars: section.maxChars,
    };
  });
  const permissionSteps = listPermissionSteps().map(
    (step): BuiltInComponent => ({
      id: componentId.permissionStep(step.name),
      kind: "permission_step",
      name: step.name,
      source: step.source,
      ...(step.source === "built-in" ? {} : provenanceOf("permission_step", step.name)),
      enabled: !step.replacedBy,
      ...(step.replacedBy ? { reason: `Replaced by the permission step "${step.replacedBy}".` } : {}),
      description: step.description,
      order: step.order,
    }),
  );
  return [
    ...tools,
    ...sections,
    ...added,
    ...code.filter((item) => item.kind === "prompt_section"),
    ...contextSources,
    ...code.filter((item) => item.kind === "context_source"),
    ...permissionSteps,
    ...compactionStrategies(resolved),
    ...lifecycleHooks(resolved),
  ];
}

/** Provenance fields of a code component, from the runtime's record. */
function provenanceOf(
  kind: CodeComponentKind,
  name: string,
): Pick<BuiltInComponent, "harness" | "pluginId" | "path" | "hash"> {
  const found = codeComponentOf(kind, name);
  if (!found) return {};
  return {
    ...(found.harness ? { harness: found.harness } : {}),
    ...(found.pluginId ? { pluginId: found.pluginId } : {}),
    ...(found.path ? { path: found.path } : {}),
    ...(found.hash ? { hash: found.hash } : {}),
  };
}

/** The SDK caller's and a plugin's compaction strategy; listed only when there is one. */
function compactionStrategies(resolved: ResolvedHarness): BuiltInComponent[] {
  const sdk = sdkCompactionStrategy();
  const plugin = pluginCompactionStrategy();
  const active = activeCompactionStrategy();
  const items: BuiltInComponent[] = [];
  for (const strategy of [sdk, plugin]) {
    if (!strategy) continue;
    const pluginId = strategy === plugin ? plugin.pluginId : undefined;
    const reason =
      strategy === active
        ? undefined
        : pluginId && sdk
          ? `The SDK caller's compaction strategy "${sdk.id}" takes precedence.`
          : pluginOffByAgent(pluginId, resolved);
    items.push({
      id: codeComponentId.compaction_strategy(strategy.id),
      kind: "compaction_strategy",
      name: strategy.id,
      source: pluginId ? "plugin" : "sdk",
      ...provenanceOf("compaction_strategy", strategy.id),
      enabled: !reason,
      ...(reason ? { reason } : {}),
      description: codeComponentOf("compaction_strategy", strategy.id)?.description || "Compaction strategy.",
      specKey: "compaction.auto",
    });
  }
  return items;
}

/** The SDK caller's and plugins' lifecycle hooks; listed only when there are some. */
function lifecycleHooks(resolved: ResolvedHarness): BuiltInComponent[] {
  return [...sdkLifecycleHooks(), ...pluginLifecycleHooks()].map((hook): BuiltInComponent => {
    const pluginId = "pluginId" in hook ? (hook.pluginId as string) : undefined;
    const reason = pluginOffByAgent(pluginId, resolved);
    return {
      id: codeComponentId.hook(hook.id),
      kind: "hook",
      name: hook.id,
      source: pluginId ? "plugin" : "sdk",
      ...provenanceOf("hook", hook.id),
      enabled: !reason,
      ...(reason ? { reason } : {}),
      description: `Observes ${hook.event} events.`,
      event: hook.event,
    };
  });
}
