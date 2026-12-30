/**
 * Which tools, MCP servers, skills, and sub-agents an Agent keeps, from its
 * `include` and `exclude` lists, and the settings it gives single tools
 * (`tools.config`).
 *
 * A name matches a list entry exactly, or by pattern where `*` stands for any
 * run of characters (`mcp__github__*`, `Task*`). Without `include` everything
 * is kept; with it, only matching names. `exclude` is applied after
 * `include` and wins over it. An empty `include` keeps nothing.
 *
 * A sub-agent's harness is tied to its parent's with `limitTo()`: it keeps
 * nothing its parent leaves out, whatever its own lists say.
 */

import { describeSource } from "./format.js";
import type { ResolvedHarness, ResolvedHarnessValue } from "./resolve.js";
import { READ_ONLY_SETTINGS, BASH_ONLY_SETTINGS, SHELL_TOOLS, type ToolConfig } from "./spec.js";

export type HarnessSelection = "tools" | "mcpServers" | "skills" | "agents" | "plugins" | "hooks" | "rules";

const patterns = new Map<string, RegExp>();

/** Whether `name` matches a list entry: the same name, or a pattern with `*`. */
export function selectionMatches(entry: string, name: string): boolean {
  if (!entry.includes("*")) return entry === name;
  let pattern = patterns.get(entry);
  if (!pattern) {
    pattern = new RegExp(`^${entry.split("*").map(escapeRegExp).join(".*")}$`);
    patterns.set(entry, pattern);
  }
  return pattern.test(name);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function listOf(entry: ResolvedHarnessValue | undefined): readonly string[] | undefined {
  return Array.isArray(entry?.value) ? (entry.value as string[]) : undefined;
}

/** The harness each sub-agent harness runs under. */
const ceilings = new WeakMap<ResolvedHarness, ResolvedHarness>();

/** Make `parent` the upper limit of `child`: every selection check of `child` also asks `parent`. */
export function limitTo(child: ResolvedHarness, parent: ResolvedHarness): void {
  if (child !== parent) ceilings.set(child, parent);
}

/** The harness `resolved` is limited to, when it is a sub-agent's. */
export function ceilingOf(resolved: ResolvedHarness): ResolvedHarness | undefined {
  return ceilings.get(resolved);
}

/** Why the Agent leaves `name` out, or undefined when it keeps it. */
export function selectionOffReason(
  resolved: ResolvedHarness,
  kind: HarnessSelection,
  name: string,
): string | undefined {
  const own = ownSelectionOffReason(resolved, kind, name);
  if (own) return own;
  const parent = ceilings.get(resolved);
  const inherited = parent ? selectionOffReason(parent, kind, name) : undefined;
  return inherited ? `Left out by the parent Agent "${parent!.name}": ${inherited}` : undefined;
}

function ownSelectionOffReason(resolved: ResolvedHarness, kind: HarnessSelection, name: string): string | undefined {
  const exclude = resolved.values[`${kind}.exclude`];
  if (listOf(exclude)?.some((entry) => selectionMatches(entry, name))) {
    return `Left out by ${kind}.exclude (${describeSource(exclude!.source, exclude!.detail)}).`;
  }
  const include = resolved.values[`${kind}.include`];
  const kept = listOf(include);
  if (kept && !kept.some((entry) => selectionMatches(entry, name))) {
    return `Not in ${kind}.include (${describeSource(include!.source, include!.detail)}).`;
  }
  return undefined;
}

/** Entries of the Agent's `include` and `exclude` lists that match none of `names`. */
export function unmatchedSelectionEntries(
  resolved: ResolvedHarness,
  kind: HarnessSelection,
  names: readonly string[],
): string[] {
  const entries = [
    ...(listOf(resolved.values[`${kind}.include`]) ?? []),
    ...(listOf(resolved.values[`${kind}.exclude`]) ?? []),
  ];
  return [...new Set(entries)].filter((entry) => !names.some((name) => selectionMatches(entry, name)));
}

/** The Agent's settings for one tool (`tools.config.<name>`); empty when it sets none. */
export function toolConfigOf(resolved: ResolvedHarness, name: string): ToolConfig {
  const config = resolved.values["tools.config"]?.value as Record<string, ToolConfig> | undefined;
  return config?.[name] ?? {};
}

/** Unknown tool names in `tools.defer` or `tools.config`, and settings on the wrong tool. */
export function toolConfigProblems(resolved: ResolvedHarness, builtInNames: readonly string[]): string[] {
  const config = (resolved.values["tools.config"]?.value as Record<string, ToolConfig> | undefined) ?? {};
  const problems: string[] = [];
  const deferred = resolved.values["tools.defer"];
  if (deferred?.source === "harness") {
    for (const name of new Set(listOf(deferred))) {
      if (!builtInNames.includes(name) && !name.startsWith("mcp__")) {
        problems.push(`tools.defer: no registered tool named ${name}`);
      }
    }
  }
  for (const [name, settings] of Object.entries(config)) {
    if (!builtInNames.includes(name) && !name.startsWith("mcp__")) {
      problems.push(`tools.config.${name} names no built-in tool`);
      continue;
    }
    const shellOnly = (["timeoutMs", "maxOutputBytes", "maxTimeoutMs", "finishReserveMs"] as const).filter(
      (key) => settings[key] !== undefined,
    );
    if (shellOnly.length > 0 && !(SHELL_TOOLS as readonly string[]).includes(name)) {
      problems.push(`tools.config.${name}: ${shellOnly.join(", ")} apply only to ${SHELL_TOOLS.join(" and ")}`);
    }
    const readOnly = READ_ONLY_SETTINGS.filter((key) => settings[key] !== undefined);
    if (readOnly.length > 0 && name !== "Read") {
      problems.push(`tools.config.${name}: ${readOnly.join(", ")} apply only to Read`);
    }
    const searchOnly = (["maxResults", "excludeGit"] as const).filter((key) => settings[key] !== undefined);
    if (searchOnly.length > 0 && name !== "Grep" && name !== "Glob") {
      problems.push(`tools.config.${name}: ${searchOnly.join(", ")} apply only to Grep and Glob`);
    }
    if (settings.maxFallbackBytes !== undefined && name !== "Grep") {
      problems.push(`tools.config.${name}: maxFallbackBytes applies only to Grep`);
    }
    if (settings.sortByMtime !== undefined && name !== "Glob") {
      problems.push(`tools.config.${name}: sortByMtime applies only to Glob`);
    }
    const bashOnly = BASH_ONLY_SETTINGS.filter((key) => settings[key] !== undefined);
    if (bashOnly.length > 0 && name !== "Bash") {
      problems.push(`tools.config.${name}: ${bashOnly.join(", ")} apply only to Bash`);
    }
  }
  return problems;
}
