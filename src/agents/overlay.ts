/**
 * Sub-agents as Harness overlays.
 *
 * Every sub-agent, whatever defines it, is an overlay: Harness values over a
 * base Agent. A Markdown definition (built in, user, project, or plugin) is
 * an overlay over the parent's Agent: its frontmatter becomes `model.main`,
 * `tools.include` / `tools.exclude`, `features.maxTurns`, `permissions.mode`,
 * and `prompt.identity` (the body, which stays the whole system prompt). An
 * Agent from `harnesses` (or a built-in one such as `default` or `minimal`)
 * is its own base: it runs with the prompt, tools, and settings it would
 * have as the main Agent.
 *
 * The overlay is then composed with the parent's harness into one frozen
 * snapshot the sub-agent runs with (`withHarness`), the same in the
 * foreground, in the background, in a worktree, and as a teammate. The
 * parent is its upper limit:
 *   - tools, MCP servers, skills, and rule files: nothing the parent leaves
 *     out (`limitTo`), and only tools in the parent's pool;
 *   - permission mode: never wider than the parent's current mode
 *     (plan < default < auto); allow rules: the parent's only; deny and ask
 *     rules: the parent's and the sub-agent's;
 *   - plugins (their code components), command hooks, formatters, the sandbox, trace
 *     and checkpoint settings: the parent's, unchanged;
 *   - the Auto Mode classifier, edit diagnostics, and Agent Teams: on only when on for both;
 *   - prompt sections and context sources defined in code: off when the
 *     parent does not run them.
 * Whatever a sub-agent asked for beyond that is reported as a narrowing.
 *
 * Name lookup: a Markdown definition wins over an Agent of the same name;
 * `harness:<name>` always names the Agent.
 */

import { activeHarness, harnessNamed } from "../harness/active.js";
import { keepsBuiltInText, type PromptSectionSetting } from "../harness/prompt.js";
import {
  definedHarnesses,
  harnessHash,
  type HarnessIssue,
  type ResolvedHarness,
  type ResolvedHarnessValue,
} from "../harness/resolve.js";
import { limitTo, selectionOffReason } from "../harness/selection.js";
import { codeSections } from "../context/codeSections.js";
import type { PermissionMode } from "../permissions/types.js";
import { findAgent, getAllAgents, loadedSubAgentOffByAgent } from "./registry.js";
import type { AgentDefinition, AgentIsolation, AgentSource } from "./types.js";

/** How `subagent_type` addresses an Agent explicitly, past a Markdown definition of the same name. */
export const HARNESS_AGENT_PREFIX = "harness:";

/** Where a sub-agent's definition comes from. */
export type SubAgentSource = AgentSource | "harness";

/** A sub-agent definition in Harness terms. */
export interface SubAgentOverlay {
  /** The name the sub-agent runs under (`subagent_type`, without `harness:`). */
  agentType: string;
  source: SubAgentSource;
  description: string;
  /** Markdown file, for definitions loaded from one. */
  filePath?: string;
  pluginId?: string;
  /**
   * The Agent the overlay applies to: absent for Markdown definitions (the
   * parent's Agent), the resolved Agent for one from `harnesses`.
   */
  base?: ResolvedHarness;
  /** Values over the base, by Harness key. */
  values: Readonly<Record<string, unknown>>;
  /** `identity`: the identity text is the whole system prompt (Markdown); `agent`: the Agent's full prompt. */
  prompt: "identity" | "agent";
  /** Markdown allow and deny lists, applied by name and in the listed order. */
  tools?: readonly string[];
  disallowedTools?: readonly string[];
  /** Model the sub-agent asks for, when its definition names one. */
  model?: string;
  maxTurns?: number;
  /** Permission mode the definition asks for; the parent's current mode otherwise. */
  permissionMode?: PermissionMode;
  isolation?: AgentIsolation;
  /** The Markdown definition itself. */
  definition?: AgentDefinition;
}

/** Something a sub-agent asked for beyond its parent's limit, and what it got. */
export interface SubAgentNarrowing {
  key: string;
  requested: unknown;
  applied: unknown;
  reason: string;
}

const isWildcard = (tools: readonly string[] | undefined) =>
  !tools || tools.length === 0 || (tools.length === 1 && tools[0] === "*");

/** The overlay of a Markdown definition: its frontmatter as Harness values over the parent's Agent. */
export function overlayFromDefinition(def: AgentDefinition): SubAgentOverlay {
  const values: Record<string, unknown> = { "prompt.identity": { text: def.getSystemPrompt() } };
  if (!isWildcard(def.tools)) values["tools.include"] = [...def.tools!];
  if (def.disallowedTools?.length) values["tools.exclude"] = [...def.disallowedTools];
  if (def.model) values["model.main"] = def.model;
  if (def.maxTurns !== undefined) values["features.maxTurns"] = def.maxTurns;
  if (def.permissionMode) values["permissions.mode"] = def.permissionMode;
  return {
    agentType: def.agentType,
    source: def.source,
    description: def.whenToUse,
    ...(def.filePath ? { filePath: def.filePath } : {}),
    ...(def.pluginId ? { pluginId: def.pluginId } : {}),
    values,
    prompt: "identity",
    ...(def.tools ? { tools: def.tools } : {}),
    ...(def.disallowedTools ? { disallowedTools: def.disallowedTools } : {}),
    ...(def.model ? { model: def.model } : {}),
    ...(def.maxTurns !== undefined ? { maxTurns: def.maxTurns } : {}),
    ...(def.permissionMode ? { permissionMode: def.permissionMode } : {}),
    ...(def.isolation ? { isolation: def.isolation } : {}),
    definition: def,
  };
}

/** A value the Agent's own spec sets (not a settings file, the environment, or a default). */
function specValue<T>(resolved: ResolvedHarness, key: string): T | undefined {
  const entry = resolved.values[key];
  return entry?.source === "harness" ? (entry.value as T) : undefined;
}

/** The overlay of an Agent from `harnesses`, resolved for `cwd`. */
export function overlayFromHarness(
  name: string,
  base: ResolvedHarness,
  description: string | undefined,
): SubAgentOverlay {
  const model = specValue<string>(base, "model.main");
  const maxTurns = specValue<number>(base, "features.maxTurns");
  const permissionMode = specValue<PermissionMode>(base, "permissions.mode");
  return {
    agentType: name,
    source: "harness",
    description: description ?? `Runs as the ${name} Agent.`,
    base,
    values: {},
    prompt: "agent",
    ...(model ? { model } : {}),
    ...(maxTurns !== undefined ? { maxTurns } : {}),
    ...(permissionMode ? { permissionMode } : {}),
  };
}

const issueText = (issue: HarnessIssue) =>
  `${issue.harness ? `${issue.harness}: ` : ""}${issue.path ? `${issue.path}: ` : ""}${issue.message}`;

/**
 * The sub-agent `subagent_type` names, for a parent whose Agent is `parent`:
 * a kept Markdown definition, else an Agent that exists and the parent keeps.
 * `error` says why there is none, in the words the Agent tool returns.
 */
export async function findSubAgent(
  subagentType: string,
  cwd: string,
  parent: ResolvedHarness = activeHarness(),
): Promise<{ overlay: SubAgentOverlay } | { error: string; offByAgent?: boolean }> {
  const explicit = subagentType.startsWith(HARNESS_AGENT_PREFIX);
  const name = explicit ? subagentType.slice(HARNESS_AGENT_PREFIX.length) : subagentType;
  if (!explicit) {
    const def = findAgent(name);
    if (def) return { overlay: overlayFromDefinition(def) };
    const offByAgent = loadedSubAgentOffByAgent(name);
    if (offByAgent) return { error: offByAgent, offByAgent: true };
  }
  const agents = await definedHarnesses(cwd).catch(() => ({}) as Record<string, { description?: string }>);
  if (!Object.hasOwn(agents, name)) return { error: `no sub-agent or Agent named "${name}"` };
  const offByAgent = selectionOffReason(parent, "agents", name);
  if (offByAgent) return { error: offByAgent, offByAgent: true };
  const base = await harnessNamed(cwd, name);
  const errors = base.issues.filter((issue) => issue.level === "error");
  if (errors.length > 0) return { error: `Agent "${name}" does not resolve: ${errors.map(issueText).join("; ")}` };
  return { overlay: overlayFromHarness(name, base, agents[name]!.description) };
}

/**
 * Agents from `harnesses` the sub-agent listing shows: those the Agent's
 * `agents.include` names exactly, when no Markdown definition has the name.
 * Listing every Agent would change every prompt, so an Agent is listed only
 * when asked for.
 */
export async function listedHarnessAgents(
  cwd: string,
  resolved: ResolvedHarness,
): Promise<Array<{ agentType: string; whenToUse: string; source: "harness" }>> {
  const include = resolved.values["agents.include"]?.value;
  if (!Array.isArray(include)) return [];
  const markdown = new Set(getAllAgents(resolved).map((def) => def.agentType));
  const named = (include as string[])
    .filter((entry) => !entry.includes("*"))
    .map((entry) => (entry.startsWith(HARNESS_AGENT_PREFIX) ? entry.slice(HARNESS_AGENT_PREFIX.length) : entry))
    .filter((entry, index, all) => all.indexOf(entry) === index && !markdown.has(entry));
  if (named.length === 0) return [];
  const agents = await definedHarnesses(cwd).catch(() => ({}) as Record<string, { description?: string }>);
  return named
    .filter((name) => Object.hasOwn(agents, name) && !selectionOffReason(resolved, "agents", name))
    .map((name) => ({
      agentType: name,
      whenToUse: agents[name]!.description ?? `Runs as the ${name} Agent.`,
      source: "harness" as const,
    }));
}

// ─── Composition ─────────────────────────────────────────────────────────

const MODE_RANK: Record<PermissionMode, number> = { plan: 0, default: 1, auto: 2, yolo: 3 };

/** Keys a sub-agent always takes from its parent. */
const INHERITED_KEYS = [
  "plugins.include",
  "plugins.exclude",
  "hooks.enabled",
  "hooks.include",
  "hooks.exclude",
  "tools.formatters",
  "tools.formatterTimeoutMs",
  "sandbox.enabled",
  "trace.level",
  "session.checkpoints",
] as const;

/** Switches a sub-agent has on only when its parent has them on. */
const CAPPED_SWITCHES = ["features.autoModeClassifier", "features.agentTeams", "tools.editDiagnostics"] as const;

export interface ComposedSubAgentHarness {
  /** The frozen harness the sub-agent runs with; limited to the parent's. */
  harness: ResolvedHarness;
  permissionMode: PermissionMode;
  /** Deny and ask rules the sub-agent adds to the parent's. */
  addedRules: { deny: string[]; ask: string[] };
  narrowed: SubAgentNarrowing[];
}

const listValue = (resolved: ResolvedHarness, key: string): string[] => {
  const value = resolved.values[key]?.value;
  return Array.isArray(value) ? (value as string[]) : [];
};

/**
 * Compose `overlay` with the parent's harness. `parentMode` is the parent's
 * current permission mode, the upper limit of the sub-agent's.
 */
export function composeSubAgentHarness(
  overlay: SubAgentOverlay,
  parent: ResolvedHarness,
  parentMode: PermissionMode,
): ComposedSubAgentHarness {
  const base = overlay.base ?? parent;
  const detail = `${overlay.agentType} (sub-agent)`;
  const narrowed: SubAgentNarrowing[] = [];
  const values: Record<string, ResolvedHarnessValue> = { ...base.values };
  const set = (key: string, value: unknown, entryDetail = detail) => {
    const previous = values[key];
    values[key] = {
      value,
      source: "harness",
      detail: entryDetail,
      applied: previous?.applied ?? true,
      contributions: [...(previous?.contributions ?? []), { source: "harness", detail: entryDetail, value }],
      ignored: previous?.ignored ?? [],
    };
  };

  for (const [key, value] of Object.entries(overlay.values)) set(key, value);

  for (const key of INHERITED_KEYS) {
    const own = values[key];
    const parents = parent.values[key];
    if (!parents) continue;
    if (own && JSON.stringify(own.value) !== JSON.stringify(parents.value)) {
      narrowed.push({
        key,
        requested: own.value,
        applied: parents.value,
        reason: "a sub-agent keeps its parent's plugins, hooks, sandbox, and trace settings",
      });
    }
    values[key] = parents;
  }

  for (const key of CAPPED_SWITCHES) {
    if (values[key]?.value === true && parent.values[key]?.value !== true) {
      narrowed.push({ key, requested: true, applied: false, reason: "off for the parent" });
      set(key, false);
    }
  }

  // Permission mode: the definition's, never wider than the parent's current one.
  // Delegates do not inherit the parent's live confirmation.
  const requested = overlay.permissionMode ?? (parentMode === "yolo" ? "default" : parentMode);
  const permissionMode = MODE_RANK[requested] > MODE_RANK[parentMode] ? parentMode : requested;
  if (permissionMode !== requested) {
    narrowed.push({
      key: "permissions.mode",
      requested,
      applied: permissionMode,
      reason: `wider than the parent's mode (${parentMode})`,
    });
  }
  set("permissions.mode", permissionMode);

  // Rules: allow only what the parent allows; deny and ask what either does.
  const parentAllow = listValue(parent, "permissions.allow");
  const extraAllow = listValue(base, "permissions.allow").filter((rule) => !parentAllow.includes(rule));
  if (extraAllow.length > 0) {
    narrowed.push({
      key: "permissions.allow",
      requested: extraAllow,
      applied: [],
      reason: "a sub-agent cannot allow what its parent does not",
    });
  }
  if (parent.values["permissions.allow"]) values["permissions.allow"] = parent.values["permissions.allow"];
  const added = (kind: "deny" | "ask") =>
    listValue(base, `permissions.${kind}`).filter((rule) => !listValue(parent, `permissions.${kind}`).includes(rule));
  const addedRules = { deny: added("deny"), ask: added("ask") };
  for (const kind of ["deny", "ask"] as const) {
    const key = `permissions.${kind}`;
    if (addedRules[kind].length > 0) set(key, [...listValue(parent, key), ...addedRules[kind]]);
    else if (parent.values[key]) values[key] = parent.values[key];
  }

  // Prompt: an Agent's full prompt lists no sub-agents and no team (a sub-agent starts neither), and runs
  // no code section its parent does not run.
  if (overlay.prompt === "agent") {
    const sections: Record<string, PromptSectionSetting> = {
      ...((values["prompt.sections"]?.value as Record<string, PromptSectionSetting> | undefined) ?? {}),
      agents: false,
      team: false,
    };
    for (const section of codeSections()) {
      if (!keepsBuiltInText(parent, section.name) && keepsBuiltInText(base, section.name)) {
        sections[section.name] = false;
        narrowed.push({
          key: `prompt.sections.${section.name}`,
          requested: true,
          applied: false,
          reason: "the parent does not run this section",
        });
      }
    }
    set("prompt.sections", sections, values["prompt.sections"]?.detail);
  }

  const harness = deepFreeze({
    name: base.name,
    chain: [...base.chain],
    values,
    issues: [...base.issues],
    hash: harnessHash(values),
  }) as ResolvedHarness;
  limitTo(harness, parent);
  return { harness, permissionMode, addedRules, narrowed };
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const item of Object.values(value)) deepFreeze(item);
    Object.freeze(value);
  }
  return value;
}

/** One line per narrowing, for the result the parent model sees. */
export function describeNarrowing(narrowing: SubAgentNarrowing): string {
  return `${narrowing.key}: asked for ${JSON.stringify(narrowing.requested)}, runs with ${JSON.stringify(narrowing.applied)} (${narrowing.reason})`;
}
