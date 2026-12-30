/**
 * SkillTool — the "Skill" tool exposed to the model.
 *
 * Loads a SKILL.md from the registry, performs `$ARGUMENTS` /
 * `${CLAUDE_SKILL_DIR}` / `${CLAUDE_SESSION_ID}` substitution, and returns
 * the resulting prompt as the tool result. The model then reads the result
 * (just like any other tool output) and continues the conversation
 * following the skill's instructions.
 *
 * Side effect: the skill's `allowed-tools` whitelist is appended to the
 * session-allow rules via `context.addSessionAllowRules`, so any tool
 * calls the skill makes during this session don't trigger another permission
 * prompt.
 *
 * Skills may request `context: fork`; those execute in a fresh sub-agent
 * context. `disable-model-invocation` remains enforced for model-originated calls.
 */

import { findSkill, loadedSkillOffByAgent } from "../services/skills/registry.js";
import type { Skill } from "../types/types.js";
import type { Tool, ToolContext, ToolResult } from "./Tool.js";
import { recordDecision, summarizeInput } from "../trace/decisions.js";
import type { SkillDecisionDetail } from "../trace/decisionTypes.js";

interface SkillInput {
  skill: string;
  args?: string;
}

const SKILL_NAME_RE = /^[a-zA-Z0-9_-]+(?::[a-zA-Z0-9_-]+)*$/;

function readInput(input: Record<string, unknown>): SkillInput {
  const skill = typeof input["skill"] === "string" ? input["skill"].trim() : "";
  const args = typeof input["args"] === "string" ? input["args"] : "";
  return { skill, args };
}

/**
 * Apply the three supported substitution variables. Order matters slightly: we substitute `${CLAUDE_SKILL_DIR}` and
 * `${CLAUDE_SESSION_ID}` BEFORE `$ARGUMENTS` so a literal `$ARGUMENTS`
 * inside an environment variable reference would still work — though in
 * practice that case should never appear.
 */
function substituteVariables(body: string, skill: Skill, args: string, sessionId: string): string {
  // Posix-style separator on all platforms so skill bodies can join paths
  // with `/` regardless of the host OS.
  const dir = skill.baseDir.split(/[\\/]/).join("/");
  return body
    .replaceAll("${CLAUDE_SKILL_DIR}", dir)
    .replaceAll("${CLAUDE_SESSION_ID}", sessionId)
    .replaceAll("$ARGUMENTS", args);
}

function buildPromptText(skill: Skill, args: string, sessionId: string): string {
  const dir = skill.baseDir.split(/[\\/]/).join("/");
  const header = `Base directory for this skill: ${dir}\n\n`;
  return header + substituteVariables(skill.body, skill, args, sessionId);
}

export const skillTool: Tool = {
  name: "Skill",
  searchHint: "invoke a slash-command skill",
  capabilities: {
    reads: "any",
    writes: "workspace",
    planModeAllowed: false,
    targets: { ruleTargetKey: "skill" },
  },
  render: { kind: "generic", summaryKey: "skill" },
  description:
    "Execute a named skill within the current conversation. Pass the skill's `name` " +
    "(as listed in the system-reminder block of available skills) and optional `args` " +
    "string. The skill's instructions are returned as text — read them and continue " +
    "the conversation following those instructions. Use a skill instead of improvising " +
    "when one matches the user's request.",
  compactHelp: {
    description: "Use a matching listed skill and follow its returned instructions in this conversation.",
    parameters: { skill: "Exact registered name", args: "Substitutes $ARGUMENTS" },
  },
  inputSchema: {
    type: "object",
    properties: {
      skill: {
        type: "string",
        description: "Name of the skill to execute (must match a skill from the registry).",
      },
      args: {
        type: "string",
        description: "Optional argument string substituted into the skill's $ARGUMENTS placeholder.",
      },
    },
    required: ["skill"],
    additionalProperties: false,
  },

  async call(input: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
    const { skill: name, args } = readInput(input);

    if (!name || !SKILL_NAME_RE.test(name)) {
      return {
        content: `Error: invalid skill name. Expected a name or plugin:name namespace. Got: ${JSON.stringify(name)}`,
        isError: true,
      };
    }

    const record = (outcome: "loaded" | "rejected", detail: Partial<SkillDecisionDetail>, reason?: string) =>
      recordDecision("skill", () => ({
        source: "skills",
        outcome,
        ...(reason ? { reason } : {}),
        ...(context.toolUseId ? { toolUseId: context.toolUseId } : {}),
        detail: { skill: name, action: "invoked" as const, via: "tool" as const, ...detail },
      }));
    const skill = findSkill(name);
    if (!skill) {
      const offByAgent = loadedSkillOffByAgent(name);
      record("rejected", {}, offByAgent ? "turned off for this Agent" : "not found");
      return {
        content: offByAgent
          ? `Error: skill "${name}" is turned off for this Agent. ${offByAgent}`
          : `Error: skill "${name}" not found. Run with --dump-system-prompt to see the available list.`,
        isError: true,
      };
    }

    if (skill.frontmatter.disableModelInvocation) {
      record("rejected", { source: skill.source }, "disable-model-invocation");
      return {
        content: `Error: skill "${name}" has disable-model-invocation: true and can only be invoked by the user via /${name}.`,
        isError: true,
      };
    }

    if (skill.frontmatter.hasForkContext) {
      record("loaded", { mode: "fork", source: skill.source });
      const { executeForkSkill } = await import("../services/skills/fork.js");
      return executeForkSkill(skill, buildPromptText(skill, args ?? "", context.sessionId ?? "skill"), context);
    }

    // Inject the skill's allowedTools into session-allow rules so subsequent
    // tool calls during this skill don't interrupt the user with permission
    // prompts. We use the same `<ToolName>` rule format as elsewhere.
    if (skill.frontmatter.allowedTools.length > 0 && context.addSessionAllowRules) {
      context.addSessionAllowRules(skill.frontmatter.allowedTools);
    }

    const sessionId = context.sessionId ?? "unknown-session";
    const promptText = buildPromptText(skill, args ?? "", sessionId);
    record("loaded", { mode: "inline", source: skill.source, body: summarizeInput(promptText) });

    return {
      content:
        `Loaded skill "${skill.name}" (${skill.source}). ` +
        `Follow the instructions below — they ARE your next steps for this turn.\n\n` +
        promptText,
    };
  },

  isReadOnly(): boolean {
    // A skill can do anything its body asks. Treat as a side-effecting tool
    // so Plan Mode rejects it.
    return false;
  },

  isEnabled(): boolean {
    return true;
  },
};
