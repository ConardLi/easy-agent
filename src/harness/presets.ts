/**
 * Official Agent presets defined in code.
 *
 * `default` is the built-in behavior itself and has no spec. Every other
 * preset is a spec over `default` that ships with Easy Agent: it resolves
 * like an Agent in `harnesses` (its values come from the harness layer, so
 * project, local, environment, flag, and policy settings still apply over
 * them), cannot be renamed or removed, and a user's `harnesses.<preset>`
 * entry is applied over it. Deleting that entry restores the preset.
 *
 * A preset sets permissions, the sandbox, and workspace trust nowhere: they
 * keep their own settings and checks.
 */

import type { HarnessSpec } from "./spec.js";

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

/** The identity text of `minimal`. */
export const MINIMAL_IDENTITY =
  "You are Easy Agent, an AI agent working in the user's workspace with the tools you are given. " +
  "Read before you change anything, keep changes to what the task needs, and report plainly what you did and what you could not do.";

/**
 * The instructions of `minimal`: the default Agent's instructions as they
 * were when the preset was introduced, kept so its prompt does not follow
 * later changes to the default.
 */
export const MINIMAL_INSTRUCTIONS = [
  "Operate directly, be concise, and prefer taking concrete actions with tools when useful.",
  "When solving coding tasks, first understand the relevant files, then make focused changes, then verify with the least expensive effective command.",
  "Prefer specialized tools over shell when possible: use Read for reading files, Edit for precise changes, Write for full file creation or overwrite, Grep for content search, Glob for file discovery, and Bash only when shell execution is actually needed.",
  "When editing code, preserve existing behavior unless the user explicitly asks for a behavior change.",
  "If a command or edit fails, explain the failure briefly and choose the next best action based on the observed result.",
  "Keep answers structured and practical. Summarize what you changed or found, and avoid unnecessary narration.",
].join("\n\n");

/**
 * `minimal`: Read, Write, Edit, and Bash with a short identity. Every
 * feature and context source is set here, so the preset does not change
 * when a later version changes a default.
 */
export const MINIMAL_SPEC: Readonly<HarnessSpec> = deepFreeze({
  description: "Read, Write, Edit, and Bash with a short identity: a small starting point for your own Agent.",
  tools: { include: ["Read", "Write", "Edit", "Bash"] },
  prompt: { identity: MINIMAL_IDENTITY, instructions: MINIMAL_INSTRUCTIONS, sections: { memory: false } },
  context: {
    agentMd: true,
    agentMdMaxChars: 50_000,
    memory: false,
    environment: true,
    gitStatus: false,
    skills: false,
    agents: false,
  },
  skills: { include: [] },
  agents: { include: [] },
  mcpServers: { include: [] },
  compaction: { auto: true, microcompact: true },
  hooks: { enabled: true },
  features: {
    agentTeams: false,
    tasks: "todo",
    autoModeClassifier: true,
    planReminder: false,
    retryInterruptedStreams: true,
    repeatedFailureLimit: 3,
    progressRecovery: true,
    verificationReminderRounds: 4,
    coerceToolInput: true,
    pairTruncatedCalls: true,
    subagentMaxTurns: 30,
    toolSearch: "off",
    promptCaching: true,
    experimentalBetas: true,
  },
  session: { checkpoints: true },
} satisfies HarnessSpec);

/** The presets with a spec, by name. */
export const PRESET_SPECS: Readonly<Record<string, Readonly<HarnessSpec>>> = Object.freeze({ minimal: MINIMAL_SPEC });

/** The spec of a preset other than `default`, or undefined. */
export function presetSpec(name: string): Readonly<HarnessSpec> | undefined {
  return Object.hasOwn(PRESET_SPECS, name) ? PRESET_SPECS[name] : undefined;
}

/** How a preset's own values are labeled where they come from (`detail` of the harness layer). */
export const presetLabel = (name: string) => `${name} (built-in)`;
