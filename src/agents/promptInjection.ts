/**
 * Format the available-agents discovery listing into a <system-reminder>
 * block. Mirrors the budget-aware formatter in services/skills/budget.ts
 * but simpler — agent counts are small (typically < 10), so we don't need
 * the three-tier degradation the skills formatter has.
 *
 * The block goes into the dynamic section of the system prompt so the
 * model knows what `subagent_type` values it can pass to the Agent tool,
 * and — equally important — what the on-disk format is when the user
 * asks the model to define a brand-new sub-agent. Without that second
 * half, models tend to fall back to `.yaml` / `.json` from their training
 * data and the loader silently ignores the file.
 */

import { joinLineParts, joinParts, type PromptPart } from "../utils/promptParts.js";
import type { AgentDefinition } from "./types.js";

const MAX_DESC_CHARS = 220;

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  if (max <= 1) return "…";
  return `${s.slice(0, max - 1).trimEnd()}…`;
}

// Include the loader contract with discovery. A fully worked template would
// repeat a sample agent, model and permission choice on unrelated requests.
const CREATION_GUIDANCE = [
  "",
  "To define a sub-agent on request, create `<cwd>/.easy-agent/agents/<name>.md` (project) or `~/.easy-agent/agents/<name>.md` (shared). Only .md files load.",
  "Start with YAML frontmatter between --- lines. Require name and description (when to use). Optional tools (allow-list, omit for all), disallowedTools (deny-list), model (inherits), maxTurns (positive integer), permissionMode (default, plan, auto). Tool lists accept CSV or YAML.",
  "The Markdown body is its system prompt. Restart Easy Agent to load it.",
].join("\n");

/** What the listing shows of a sub-agent: a Markdown definition or an Agent from `harnesses`. */
export type ListedSubAgent = Pick<AgentDefinition, "agentType" | "whenToUse"> & {
  source: AgentDefinition["source"] | "harness";
};

/** One agent's line in the listing. */
export function formatAgentListingLine(a: ListedSubAgent): string {
  const tag =
    a.source === "built-in"
      ? "built-in"
      : a.source === "project"
        ? "project"
        : a.source === "harness"
          ? "agent"
          : "user";
  return `- ${a.agentType} [${tag}]: ${truncate(a.whenToUse, MAX_DESC_CHARS)}`;
}

/**
 * Render the "available sub-agents" system-reminder block. Returns an
 * empty string when there are no agents loaded (so callers can
 * unconditionally concatenate without producing trailing whitespace) —
 * in practice this is dead code since the registry always ships the
 * two built-ins, but the contract is preserved for callers and tests.
 */
export function formatAgentsSystemReminder(agents: ListedSubAgent[]): string {
  return joinParts(formatAgentsSystemReminderParts(agents));
}

/** The same block in parts: the framing and guidance, and one part per listed sub-agent. */
export function formatAgentsSystemReminderParts(agents: ListedSubAgent[]): PromptPart[] {
  if (agents.length === 0) return [];

  // Sort built-ins to the top and otherwise alphabetically — gives the
  // model a stable, predictable listing across turns regardless of the
  // order custom agent files were loaded.
  const sorted = [...agents].sort((a, b) => {
    if (a.source === "built-in" && b.source !== "built-in") return -1;
    if (a.source !== "built-in" && b.source === "built-in") return 1;
    return a.agentType.localeCompare(b.agentType);
  });

  const framing = (text: string): PromptPart => ({ component: "prompt_section:agents", text });
  return joinLineParts([
    ...[
      "<system-reminder>",
      "Available sub-agents you can invoke via the `Agent` tool. Delegate substantial independent work with a self-contained prompt, short description and subagent_type. Each has separate context and tools, with no parent history.",
      "Use foreground when you need the answer to proceed. Use run_in_background for parallel work or on request. Completion arrives via <task-notification>. Continue independent work or tell the user what you launched and end your response. Do not poll, sleep or read the running task's output.",
      "",
    ].map(framing),
    // The `agent:` component ids of src/harness/components.ts.
    ...sorted.map((agent) => ({
      component: `agent:${agent.source}:${agent.agentType}`,
      text: formatAgentListingLine(agent),
    })),
    framing(CREATION_GUIDANCE),
    framing("</system-reminder>"),
  ]);
}
