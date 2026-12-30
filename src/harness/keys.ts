/**
 * Every setting a Harness spec can carry, and where its value comes from today.
 *
 * Each key names its spec path, its built-in default, the top-level settings
 * key and environment variable that already control it, and whether this
 * build applies it. The built-in `default` harness is these defaults plus the
 * current settings and environment, so it reproduces today's behavior.
 *
 * `applied: false` marks keys that a spec may already carry but that no code
 * reads yet; the resolver reports them when a spec sets one.
 *
 * This module must not import a module that reads the active harness: the
 * import cycle would evaluate the key table before that module's defaults
 * exist. Defaults of such modules are declared here and re-exported there.
 */

import type { SettingScope } from "../config/catalog.js";
import type { HarnessComponent } from "./spec.js";
import { configBoolean, configInteger, configEnum, configString } from "../config/values.js";
import { ENVIRONMENT_PROFILE_ID } from "../config/modelSchema.js";

/** Retries for a failed model request when nothing sets `features.maxRetries`. */
export const DEFAULT_MAX_RETRIES = 10;
/** Inspection rounds after a confirmed edit before prompting a verification review. */
export const DEFAULT_VERIFICATION_REMINDER_ROUNDS = 4;
/** Characters for the skill listing when nothing sets `skills.listingBudgetChars`. */
export const DEFAULT_BUDGET_CHARS = 8000;
/** Recent messages compaction keeps as they are when nothing sets `compaction.keepRecentMessages`. */
export const DEFAULT_KEEP_RECENT_MESSAGES = 8;
/** Share of the effective window at which old tool results are cleared when nothing sets `compaction.microcompactThreshold`. */
export const DEFAULT_MICROCOMPACT_THRESHOLD = 0.5;
/** Minutes without a model response after which old tool results are cleared when nothing sets `compaction.microcompactIdleMinutes`. */
export const DEFAULT_MICROCOMPACT_IDLE_MINUTES = 60;
export const DEFAULT_MICROCOMPACT_MIN_MESSAGES = 10;
export const DEFAULT_MIN_CLEARED_CHARS = 1_000;
export const DEFAULT_SUMMARY_MAX_TOKENS = 8_000;
export const DEFAULT_SUMMARY_RESULT_CHARS = 4_000;
export const DEFAULT_MAX_SUMMARY_TRIMS = 3;
export const DEFAULT_RESTORE_FILE_BYTES = 1_000_000;
/** Recently read files a summary brings back when nothing sets `compaction.restoreFiles`. */
export const DEFAULT_RESTORE_FILES = 5;
/** Tokens of restored requests, files and plan after a summary when nothing sets `compaction.restoreTokens`. */
export const DEFAULT_RESTORE_TOKENS = 20_000;
/** Characters of AGENTS.md and AGENT.md content in the prompt when nothing sets `context.agentMdMaxChars`. */
export const DEFAULT_AGENT_MD_MAX_CHARS = 50_000;
/** Characters of the git status list in the prompt when nothing sets `context.gitStatusMaxChars`. */
export const DEFAULT_GIT_STATUS_MAX_CHARS = 2_000;

export type HarnessLayerSource =
  | "built-in"
  | "user"
  | "harness"
  | "project"
  | "local"
  | "environment"
  | "flag"
  | "policy";

export interface HarnessSettingsInput {
  /** Top-level settings key (dotted for a field of an object setting). */
  key: string;
  /** The value in one settings layer, or undefined when that layer does not set it. */
  read: (raw: Record<string, unknown>) => unknown;
  scope: Exclude<SettingScope, "user-file" | "local-file">;
}

export type HarnessEnvRead =
  | { value: unknown; name: string }
  | { invalid: string; name: string; raw: string }
  | undefined;

export interface HarnessEnvInput {
  names: readonly string[];
  read: (env: NodeJS.ProcessEnv) => HarnessEnvRead;
}

export interface HarnessKey {
  path: string;
  component: HarnessComponent;
  summary: string;
  defaultValue?: unknown;
  /** `union` concatenates every accepted layer (rule lists); `replace` keeps the last one. */
  merge: "replace" | "union";
  settings?: HarnessSettingsInput;
  env?: HarnessEnvInput;
  /** Set by `--agent-teams` on the command line. */
  argvAgentTeams?: boolean;
  applied: boolean;
}

// ─── Settings readers (same acceptance rules as the current loaders) ───

const trimmedString =
  (key: string) =>
  (raw: Record<string, unknown>): string | undefined => {
    const value = raw[key];
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
  };

const boolean =
  (key: string) =>
  (raw: Record<string, unknown>): boolean | undefined => {
    const value = raw[key];
    return typeof value === "boolean" ? value : undefined;
  };

const ruleList =
  (key: string) =>
  (raw: Record<string, unknown>): string[] | undefined => {
    const value = raw[key];
    if (!Array.isArray(value)) return undefined;
    return value
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter(Boolean);
  };

const modelRole =
  (role: string) =>
  (raw: Record<string, unknown>): unknown => {
    const roles = raw.modelRoles;
    return roles && typeof roles === "object" ? (roles as Record<string, unknown>)[role] : undefined;
  };

function permissionMode(raw: Record<string, unknown>): string | undefined {
  const mode = raw.mode;
  if (mode === "default" || mode === "plan" || mode === "auto") return mode;
  return raw.autoMode === true ? "auto" : undefined;
}

function positiveInteger(raw: Record<string, unknown>, key: string): number | undefined {
  const value = raw[key];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : undefined;
}

// ─── Environment readers ───────────────────────────────────────────────

function envValue(name: string, parse: (value: string | undefined, name: string) => unknown): HarnessEnvInput {
  return {
    names: [name],
    read: (env) => {
      const value = parse(env[name], name);
      return value === undefined ? undefined : { value, name };
    },
  };
}
const envInteger = (name: string, min = 1) => envValue(name, (value, field) => configInteger(value, field, min));
const envBoolean = (name: string, invert = false) =>
  envValue(name, (value, field) => {
    const parsed = configBoolean(value, field);
    return parsed === undefined ? undefined : invert ? !parsed : parsed;
  });
const reasoningField =
  (key: string) =>
  (raw: Record<string, unknown>): unknown =>
    raw.reasoning && typeof raw.reasoning === "object" ? (raw.reasoning as Record<string, unknown>)[key] : undefined;

// ─── Keys ──────────────────────────────────────────────────────────────

const specOnly = (path: string, component: HarnessComponent, summary: string, defaultValue?: unknown): HarnessKey => ({
  path,
  component,
  summary,
  ...(defaultValue === undefined ? {} : { defaultValue }),
  merge: "replace",
  applied: false,
});

const selection = (component: HarnessComponent, noun: string, applied = false): HarnessKey[] => [
  { ...specOnly(`${component}.include`, component, `Only these ${noun}.`), applied },
  { ...specOnly(`${component}.exclude`, component, `Leave out these ${noun}.`), applied },
];

export const HARNESS_KEYS: readonly HarnessKey[] = [
  {
    path: "model.main",
    component: "model",
    summary: "Main model profile ID; unset selects the only available profile.",
    defaultValue: "",
    merge: "replace",
    settings: { key: "model", read: trimmedString("model"), scope: "trusted" },
    env: {
      names: ["EASY_AGENT_PROFILE", "EASY_AGENT_PROTOCOL", "EASY_AGENT_MODEL", "EASY_AGENT_BASE_URL"],
      read: (env) => {
        const canonical = env;
        if (
          configString(canonical.EASY_AGENT_PROFILE) &&
          ["EASY_AGENT_PROTOCOL", "EASY_AGENT_MODEL", "EASY_AGENT_BASE_URL"].some((name) =>
            configString(canonical[name]),
          )
        ) {
          return { value: ENVIRONMENT_PROFILE_ID, name: "environment.connection" };
        }
        if (configString(canonical.EASY_AGENT_PROFILE))
          return { value: canonical.EASY_AGENT_PROFILE!.trim(), name: "EASY_AGENT_PROFILE" };
        if (
          ["EASY_AGENT_PROTOCOL", "EASY_AGENT_MODEL", "EASY_AGENT_BASE_URL"].some((name) =>
            configString(canonical[name]),
          )
        ) {
          return { value: ENVIRONMENT_PROFILE_ID, name: "EASY_AGENT_PROTOCOL/EASY_AGENT_MODEL" };
        }
        return undefined;
      },
    },
    applied: true,
  },
  ...(["background", "think", "longContext", "compaction", "webFetch"] as const).map(
    (role): HarnessKey => ({
      path: `model.roles.${role}`,
      component: "model",
      summary: `Model for the ${role} role.`,
      merge: "replace",
      settings: { key: `modelRoles.${role}`, read: modelRole(role), scope: "trusted" },
      applied: true,
    }),
  ),
  {
    path: "model.roles.classifier",
    component: "model",
    summary: "Model for the Auto Mode classifier; unset uses the session's model.",
    merge: "replace",
    settings: { key: "modelRoles.classifier", read: modelRole("classifier"), scope: "trusted" },
    env: envValue("EASY_AGENT_AUTO_MODE_MODEL", (value) => configString(value)),
    applied: true,
  },

  ...selection("tools", "tools", true),
  {
    ...specOnly(
      "tools.defer",
      "tools",
      "Additional exact tool names to load on demand when ToolSearch is available. An empty list preserves only the tools' own loading rules.",
      Object.freeze(["Agent", "TaskCreate", "TaskUpdate", "MemoryWrite"]),
    ),
    applied: true,
  },
  {
    ...specOnly(
      "tools.config",
      "tools",
      "Settings of single tools by name: timeoutMs, maxTimeoutMs, finishReserveMs, maxOutputBytes, persistCwd, background, maxResultChars, maxLines, maxLineChars, rejectBinary, readNotebooks, resizeImages, maxImageBytes, maxNotebookBytes, maxResults, excludeGit, maxFallbackBytes, sortByMtime.",
    ),
    applied: true,
  },
  {
    ...specOnly(
      "tools.compactDescriptions",
      "tools",
      "Use concise descriptions for built-in tools that provide them. Keeps the same parameters, tool selection and search index.",
      false,
    ),
    applied: true,
  },
  {
    ...specOnly(
      "tools.compactShellResults",
      "tools",
      "Omit long commands echoed in matching shell results sent to the model. Keep the full session history.",
      false,
    ),
    applied: true,
  },
  {
    ...specOnly(
      "tools.readBeforeEdit",
      "tools",
      "Edit, MultiEdit, and Write change an existing file only after Read, and only while it is unchanged since.",
      true,
    ),
    applied: true,
  },
  {
    ...specOnly(
      "tools.editDiagnostics",
      "tools",
      "Report new errors from an active language server after editing.",
      true,
    ),
    applied: true,
  },
  {
    ...specOnly("tools.diagnosticTimeoutMs", "tools", "Total time in milliseconds for both diagnostic snapshots.", 800),
    applied: true,
  },
  {
    ...specOnly("tools.diagnosticLimit", "tools", "Maximum new errors shown per edit.", 5),
    applied: true,
  },
  {
    ...specOnly(
      "tools.formatters",
      "tools",
      "Optional formatters by file extension. Each array contains the absolute executable path and fixed arguments. Reads stdin and writes stdout.",
    ),
    applied: true,
  },
  {
    ...specOnly("tools.formatterTimeoutMs", "tools", "Maximum time in milliseconds for one formatter.", 2000),
    applied: true,
  },
  {
    path: "tools.respectGitignore",
    component: "tools",
    summary: "Glob and Grep skip files ignored by git.",
    defaultValue: true,
    merge: "replace",
    settings: { key: "respectGitignore", read: boolean("respectGitignore"), scope: "trusted" },
    applied: true,
  },
  {
    path: "tools.webSearchBackend",
    component: "tools",
    summary: "WebSearch backend; unset picks one from the model endpoint.",
    merge: "replace",
    env: envValue("EASY_AGENT_WEB_SEARCH_BACKEND", (value, name) => configEnum(value, name, ["bing", "api"])),
    applied: true,
  },

  { ...specOnly("prompt.identity", "prompt", "Identity section text; empty leaves it out."), applied: true },
  {
    ...specOnly("prompt.instructions", "prompt", "Instructions that follow the identity; empty leaves them out."),
    applied: true,
  },
  {
    path: "prompt.language",
    component: "prompt",
    summary: "Language the agent replies in.",
    merge: "replace",
    settings: { key: "language", read: trimmedString("language"), scope: "trusted" },
    applied: true,
  },
  {
    ...specOnly("prompt.sections", "prompt", "Dynamic sections turned off, replaced, moved, or added."),
    applied: true,
  },

  ...(
    [
      ["context.agentMd", "Load AGENTS.md and AGENT.md files."],
      ["context.memory", "Load the project memory index."],
      ["context.environment", "Include the working directory, date, and operating system."],
      ["context.gitStatus", "Include the git snapshot taken when the session starts."],
      ["context.skills", "Include the skill listing."],
      ["context.agents", "Include the sub-agent listing."],
    ] as const
  ).map(([keyPath, summary]): HarnessKey => ({ ...specOnly(keyPath, "context", summary, true), applied: true })),
  {
    ...specOnly(
      "context.agentMdMaxChars",
      "context",
      "Characters of AGENTS.md and AGENT.md content; files nearest the working directory are kept first, and files with the same content load once.",
      DEFAULT_AGENT_MD_MAX_CHARS,
    ),
    applied: true,
  },
  {
    ...specOnly(
      "context.gitStatusMaxChars",
      "context",
      "Characters of the changed-file list in the git snapshot; the branch, the latest commit, and the number of changed paths stay.",
      DEFAULT_GIT_STATUS_MAX_CHARS,
    ),
    applied: true,
  },

  {
    ...specOnly(
      "compaction.auto",
      "compaction",
      "Summarize the conversation automatically near the context limit and after a prompt-too-long error.",
      true,
    ),
    applied: true,
  },
  {
    ...specOnly(
      "compaction.autoThreshold",
      "compaction",
      "Fraction of the effective window that starts auto-compaction; unset starts it a fixed buffer below the window.",
    ),
    applied: true,
  },
  {
    ...specOnly(
      "compaction.microcompact",
      "compaction",
      "Clear old results of tools that can be called again (Read, Grep, Bash, ...) and old images once the conversation reaches compaction.microcompactThreshold or has been idle.",
      true,
    ),
    applied: true,
  },
  {
    ...specOnly(
      "compaction.microcompactThreshold",
      "compaction",
      "Fraction of the effective window at which old tool results are cleared; never past the auto-compaction threshold.",
      DEFAULT_MICROCOMPACT_THRESHOLD,
    ),
    applied: true,
  },
  {
    ...specOnly(
      "compaction.microcompactIdleMinutes",
      "compaction",
      "Minutes without a model response after which the next turn clears old tool results whatever the size; 0 turns it off.",
      DEFAULT_MICROCOMPACT_IDLE_MINUTES,
    ),
    applied: true,
  },
  {
    ...specOnly(
      "compaction.microcompactMinMessages",
      "compaction",
      "Minimum history length before clearing old tool results and images.",
      DEFAULT_MICROCOMPACT_MIN_MESSAGES,
    ),
    applied: true,
  },
  {
    ...specOnly(
      "compaction.microcompactMinChars",
      "compaction",
      "Minimum length of a text tool result eligible for clearing.",
      DEFAULT_MIN_CLEARED_CHARS,
    ),
    applied: true,
  },
  {
    ...specOnly(
      "compaction.summaryMaxTokens",
      "compaction",
      "Output limit of the summary request, capped by the model's output budget.",
      DEFAULT_SUMMARY_MAX_TOKENS,
    ),
    applied: true,
  },
  {
    ...specOnly(
      "compaction.summaryResultChars",
      "compaction",
      "Characters kept from the start and end of each tool result in the summary request.",
      DEFAULT_SUMMARY_RESULT_CHARS,
    ),
    applied: true,
  },
  {
    ...specOnly(
      "compaction.summaryTrimRetries",
      "compaction",
      "Retries with earlier messages removed when the summary input exceeds the model window. Set to 0 to disable retries.",
      DEFAULT_MAX_SUMMARY_TRIMS,
    ),
    applied: true,
  },
  {
    ...specOnly(
      "compaction.restoreFileBytes",
      "compaction",
      "Maximum size in bytes of a file restored after a summary.",
      DEFAULT_RESTORE_FILE_BYTES,
    ),
    applied: true,
  },
  {
    ...specOnly(
      "compaction.restoreFiles",
      "compaction",
      "Files read or changed before a summary whose current content follows it; 0 turns it off.",
      DEFAULT_RESTORE_FILES,
    ),
    applied: true,
  },
  {
    ...specOnly(
      "compaction.restorePlan",
      "compaction",
      "Follow a summary with the unfinished plan items and the session's plan file.",
      true,
    ),
    applied: true,
  },
  {
    ...specOnly(
      "compaction.restoreTokens",
      "compaction",
      "Tokens of restored requests, files and plan after a summary; at most a quarter of the auto-compaction threshold.",
      DEFAULT_RESTORE_TOKENS,
    ),
    applied: true,
  },
  {
    ...specOnly(
      "compaction.keepRecentMessages",
      "compaction",
      "Recent messages compaction keeps as they are: their tool results are not cleared, and a summary keeps them after it.",
      DEFAULT_KEEP_RECENT_MESSAGES,
    ),
    applied: true,
  },
  {
    path: "compaction.contextWindow",
    component: "compaction",
    summary: "Context window size; unset uses the model's.",
    merge: "replace",
    env: envInteger("EASY_AGENT_MAX_CONTEXT_TOKENS"),
    applied: true,
  },

  {
    path: "permissions.mode",
    component: "permissions",
    summary: "Permission mode at startup.",
    defaultValue: "default",
    merge: "replace",
    settings: { key: "mode", read: permissionMode, scope: "user" },
    applied: true,
  },
  {
    path: "permissions.allow",
    component: "permissions",
    summary: "Rules that skip confirmation.",
    defaultValue: [],
    merge: "union",
    settings: { key: "allow", read: ruleList("allow"), scope: "trusted" },
    applied: true,
  },
  {
    path: "permissions.deny",
    component: "permissions",
    summary: "Rules that reject a call.",
    defaultValue: [],
    merge: "union",
    settings: { key: "deny", read: ruleList("deny"), scope: "any" },
    applied: true,
  },
  {
    path: "permissions.ask",
    component: "permissions",
    summary: "Rules that always ask.",
    defaultValue: [],
    merge: "union",
    settings: { key: "ask", read: ruleList("ask"), scope: "trusted" },
    applied: false,
  },

  specOnly("sandbox.enabled", "sandbox", "Run shell commands in the sandbox."),
  { ...specOnly("hooks.enabled", "hooks", "Run command hooks.", true), applied: true },
  ...selection("hooks", "hook selection keys", true),
  ...selection("rules", "rule file paths (memory for the memory index)", true),

  ...selection("skills", "skills", true),
  {
    path: "skills.listingBudgetChars",
    component: "skills",
    summary: "Characters for the skill listing.",
    defaultValue: DEFAULT_BUDGET_CHARS,
    merge: "replace",
    env: envInteger("EASY_AGENT_SKILL_CHAR_BUDGET"),
    applied: true,
  },
  ...selection("agents", "sub-agents", true),
  ...selection("commands", "commands"),
  {
    path: "outputStyle",
    component: "outputStyle",
    summary: "Active output style; unset is the default style.",
    merge: "replace",
    settings: { key: "outputStyle", read: trimmedString("outputStyle"), scope: "trusted" },
    applied: true,
  },
  ...selection("mcpServers", "MCP servers", true),
  ...selection("plugins", "plugins", true),

  {
    path: "features.agentTeams",
    component: "features",
    summary: "Agent Teams tools.",
    defaultValue: false,
    merge: "replace",
    env: envBoolean("EASY_AGENT_TEAMS"),
    argvAgentTeams: true,
    applied: true,
  },
  {
    ...specOnly(
      "features.tasks",
      "features",
      "Task tracking a session starts with: task (persistent task list) or todo (session-only list).",
      "task",
    ),
    applied: true,
  },
  {
    ...specOnly(
      "features.autoModeClassifier",
      "features",
      "Auto Mode asks the classifier about actions no rule decides; off asks the user.",
      true,
    ),
    applied: true,
  },
  {
    ...specOnly(
      "features.planReminder",
      "features",
      "Remind the model of its unfinished plan after several tool rounds without a plan update.",
      true,
    ),
    applied: true,
  },
  {
    path: "features.toolSearch",
    component: "features",
    summary: "Defer tool schemas: off, auto, or on.",
    defaultValue: "on",
    merge: "replace",
    settings: { key: "toolSearch", read: (raw) => raw.toolSearch, scope: "trusted" },
    applied: true,
  },
  {
    path: "features.toolSearchAutoThreshold",
    component: "features",
    summary: "Context-window percentage at which auto ToolSearch defers schemas.",
    defaultValue: 10,
    merge: "replace",
    settings: {
      key: "toolSearchAutoThreshold",
      read: (raw) => raw.toolSearchAutoThreshold,
      scope: "trusted",
    },
    applied: true,
  },
  {
    path: "reasoning.mode",
    component: "reasoning",
    summary: "Reasoning intent: auto uses confirmed model capabilities.",
    defaultValue: "auto",
    merge: "replace",
    settings: { key: "reasoning.mode", read: reasoningField("mode"), scope: "trusted" },
    env: envValue("EASY_AGENT_REASONING", (value, name) => configEnum(value, name, ["auto", "on", "off"])),
    applied: true,
  },
  {
    path: "reasoning.budgetTokens",
    component: "reasoning",
    summary: "Reasoning budget in tokens.",
    merge: "replace",
    settings: { key: "reasoning.budgetTokens", read: reasoningField("budgetTokens"), scope: "trusted" },
    env: envInteger("EASY_AGENT_REASONING_BUDGET_TOKENS"),
    applied: true,
  },
  {
    path: "reasoning.effort",
    component: "reasoning",
    summary: "Default reasoning effort; unset lets the model decide.",
    merge: "replace",
    settings: {
      key: "reasoning.effort",
      read: reasoningField("effort"),
      scope: "trusted",
    },
    applied: true,
  },
  {
    path: "features.promptCaching",
    component: "features",
    summary: "Prompt-cache markers and keys in requests.",
    defaultValue: true,
    merge: "replace",
    env: envBoolean("EASY_AGENT_DISABLE_PROMPT_CACHING", true),
    applied: true,
  },
  {
    path: "features.experimentalBetas",
    component: "features",
    summary: "Experimental beta request fields.",
    defaultValue: true,
    merge: "replace",
    env: envBoolean("EASY_AGENT_DISABLE_EXPERIMENTAL_BETAS", true),
    applied: true,
  },
  {
    path: "features.maxRetries",
    component: "features",
    summary: "Retries for a failed model request.",
    defaultValue: DEFAULT_MAX_RETRIES,
    merge: "replace",
    env: envInteger("EASY_AGENT_MAX_RETRIES", 0),
    applied: true,
  },
  {
    ...specOnly(
      "features.retryInterruptedStreams",
      "features",
      "Retry an interrupted response before the first tool call, within maxRetries.",
      true,
    ),
    applied: true,
  },
  {
    ...specOnly(
      "features.repeatedFailureLimit",
      "features",
      "Stop after this many identical consecutive tool failures. Warn on the second. Zero disables the guard.",
      3,
    ),
    applied: true,
  },
  {
    ...specOnly(
      "features.progressRecovery",
      "features",
      "Refocus extended inspection and verification. Renew the continuation budget once after a successful file edit.",
      true,
    ),
    applied: true,
  },
  {
    ...specOnly(
      "features.verificationReminderRounds",
      "features",
      "Inspection rounds after an edit before the first verification reminder. Requires progressRecovery and planReminder. Does not limit checks.",
      DEFAULT_VERIFICATION_REMINDER_ROUNDS,
    ),
    applied: true,
  },
  {
    ...specOnly(
      "features.coerceToolInput",
      "features",
      "Accept JSON boolean and number strings for explicitly typed tool fields before validation.",
      true,
    ),
    applied: true,
  },
  {
    ...specOnly(
      "features.pairTruncatedCalls",
      "features",
      "Report closed calls before an output cutoff as cancelled, without executing them.",
      true,
    ),
    applied: true,
  },
  {
    ...specOnly(
      "features.subagentMaxTurns",
      "features",
      "Default tool-turn limit for a sub-agent without its own limit.",
      30,
    ),
    applied: true,
  },
  {
    path: "features.maxTurns",
    component: "features",
    summary: "Tool-turn limit per request; unset uses the frontend default.",
    merge: "replace",
    settings: { key: "maxTurns", read: (raw) => positiveInteger(raw, "maxTurns"), scope: "trusted" },
    applied: true,
  },

  {
    path: "session.autoTitle",
    component: "session",
    summary: "After the first task, the background model names an untitled session. Greetings alone are skipped.",
    defaultValue: true,
    merge: "replace",
    settings: { key: "autoTitle", read: boolean("autoTitle"), scope: "trusted" },
    applied: true,
  },
  {
    path: "session.checkpoints",
    component: "session",
    summary: "File checkpoints before Write, Edit, and MultiEdit.",
    defaultValue: true,
    merge: "replace",
    settings: { key: "checkpointingEnabled", read: boolean("checkpointingEnabled"), scope: "trusted" },
    env: envBoolean("EASY_AGENT_DISABLE_CHECKPOINTING", true),
    applied: true,
  },
  {
    ...specOnly(
      "trace.level",
      "trace",
      "Request and decision records: summary writes each request's parts (sizes, tokens, hashes) and the runtime's decisions next to the transcript; full also keeps the redacted request bodies, model output, and stream events; off writes none.",
      "summary",
    ),
    applied: true,
  },
];

export const HARNESS_KEY_BY_PATH: ReadonlyMap<string, HarnessKey> = new Map(HARNESS_KEYS.map((key) => [key.path, key]));
