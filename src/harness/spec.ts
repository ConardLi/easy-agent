/**
 * Harness specification: what one Agent is made of.
 *
 * A spec is declarative JSON. User-defined Agents live in the user settings
 * file under `harnesses.<name>`; the built-in `default` is the current
 * behavior and has no explicit values. Every field is optional, so a spec
 * only states what differs from what it extends.
 *
 * Objects are strict: a misspelled key is reported instead of silently
 * ignored.
 */

import { z } from "zod";
import { ReasoningSchema } from "../config/modelSchema.js";

/** Built-in harnesses. Their values come from the defaults in `keys.ts`. */
export const BUILT_IN_HARNESSES = ["default", "minimal"] as const;
export type BuiltInHarnessName = (typeof BUILT_IN_HARNESSES)[number];

/** Letters, digits, `.`, `_`, and `-`, starting with a letter or digit. */
export const HARNESS_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Inline text, or a file whose content is the text. Relative paths resolve against `~/.easy-agent/`. */
export const TextSourceSchema = z.union([
  z.string(),
  z.strictObject({ text: z.string() }),
  z.strictObject({ file: z.string().trim().min(1) }),
]);
export type TextSource = z.infer<typeof TextSourceSchema>;

const Names = z.array(z.string().trim().min(1));
const Rules = z.array(z.string().trim().min(1));
const Selection = { include: Names.optional(), exclude: Names.optional() };
const ModelHandle = z.string().trim().min(1);
const PositiveInteger = z.number().int().positive();

/** Settings of one tool, by tool name. */
export const ToolConfigSchema = z.strictObject({
  /** Bash and PowerShell: timeout of a command whose call sets none. */
  timeoutMs: PositiveInteger.optional(),
  /** Bash and PowerShell: command output kept for the model. */
  maxOutputBytes: PositiveInteger.optional(),
  /** Any tool: result characters before the result is truncated. */
  maxResultChars: PositiveInteger.optional(),
  /** Read: lines returned when the call sets no limit. */
  maxLines: PositiveInteger.optional(),
  /** Read: characters of one line before the rest of the line is cut. */
  maxLineChars: PositiveInteger.optional(),
  /** Read: reject binary data, display notebook source cells and downscale large image previews. */
  rejectBinary: z.boolean().optional(),
  readNotebooks: z.boolean().optional(),
  resizeImages: z.boolean().optional(),
  maxImageBytes: PositiveInteger.optional(),
  maxNotebookBytes: PositiveInteger.optional(),
  /** Grep and Glob: maximum rows returned and whether to skip Git internals. */
  maxResults: PositiveInteger.optional(),
  excludeGit: z.boolean().optional(),
  /** Maximum file size when Grep runs without ripgrep. */
  maxFallbackBytes: PositiveInteger.optional(),
  /** Glob: show recently modified files first. */
  sortByMtime: z.boolean().optional(),
  /** Bash and PowerShell: the longest timeout a call may set. */
  maxTimeoutMs: PositiveInteger.optional(),
  /** Maximum time to keep for final output on a timed foreground shell call. */
  finishReserveMs: z.number().int().min(0).max(2_147_483_647).optional(),
  /** Bash: the next command starts in the directory the last one ended in. */
  persistCwd: z.boolean().optional(),
  /** Bash: commands may run in the background. */
  background: z.boolean().optional(),
});
export type ToolConfig = z.infer<typeof ToolConfigSchema>;
/** Tools that read `timeoutMs` and `maxOutputBytes`. */
export const SHELL_TOOLS = ["Bash", "PowerShell"] as const;
/** Settings only Read uses. */
export const READ_ONLY_SETTINGS = [
  "maxLines",
  "maxLineChars",
  "rejectBinary",
  "readNotebooks",
  "resizeImages",
  "maxImageBytes",
  "maxNotebookBytes",
] as const;
/** Settings only Bash uses. */
export const BASH_ONLY_SETTINGS = ["persistCwd", "background"] as const;

const PromptSectionSchema = z.union([
  z.boolean(),
  z
    .strictObject({
      text: z.string().optional(),
      file: z.string().trim().min(1).optional(),
      /** Name of the section this one follows; `instructions` puts it first in the dynamic block. */
      after: z.string().trim().min(1).optional(),
    })
    .refine((section) => section.text === undefined || section.file === undefined, {
      message: "set text or file, not both",
    }),
]);

export const HarnessSpecSchema = z.strictObject({
  extends: z.string().trim().min(1).optional(),
  description: z.string().optional(),
  reasoning: ReasoningSchema.optional(),
  model: z
    .strictObject({
      main: ModelHandle.optional(),
      roles: z
        .strictObject({
          background: ModelHandle.optional(),
          think: ModelHandle.optional(),
          longContext: ModelHandle.optional(),
          classifier: ModelHandle.optional(),
          compaction: ModelHandle.optional(),
          webFetch: ModelHandle.optional(),
        })
        .optional(),
    })
    .optional(),
  tools: z
    .strictObject({
      ...Selection,
      /** Additional exact tool names to discover through ToolSearch when supported. */
      defer: Names.refine((names) => names.every((name) => name !== "ToolSearch" && !name.includes("*")), {
        message: "use exact tool names other than ToolSearch",
      }).optional(),
      config: z.record(z.string().trim().min(1), ToolConfigSchema).optional(),
      respectGitignore: z.boolean().optional(),
      compactDescriptions: z.boolean().optional(),
      compactShellResults: z.boolean().optional(),
      readBeforeEdit: z.boolean().optional(),
      editDiagnostics: z.boolean().optional(),
      diagnosticTimeoutMs: PositiveInteger.max(5000).optional(),
      diagnosticLimit: PositiveInteger.max(50).optional(),
      /** A fixed executable and arguments. Input and output are UTF-8 text. */
      formatters: z.record(z.string().regex(/^\.[\w+-]+$/), z.array(z.string().min(1)).min(1)).optional(),
      formatterTimeoutMs: PositiveInteger.max(30000).optional(),
      webSearchBackend: z.enum(["bing", "api"]).optional(),
    })
    .optional(),
  prompt: z
    .strictObject({
      identity: TextSourceSchema.optional(),
      instructions: TextSourceSchema.optional(),
      language: z.string().trim().min(1).optional(),
      sections: z.record(z.string().trim().min(1), PromptSectionSchema).optional(),
    })
    .optional(),
  context: z
    .strictObject({
      agentMd: z.boolean().optional(),
      memory: z.boolean().optional(),
      environment: z.boolean().optional(),
      gitStatus: z.boolean().optional(),
      skills: z.boolean().optional(),
      agents: z.boolean().optional(),
      /** Characters of AGENTS.md and AGENT.md content in the prompt. */
      agentMdMaxChars: PositiveInteger.optional(),
      /** Characters of the changed-file list in the git snapshot. */
      gitStatusMaxChars: PositiveInteger.optional(),
    })
    .optional(),
  compaction: z
    .strictObject({
      auto: z.boolean().optional(),
      /** Fraction of the effective context window at which auto-compaction starts. */
      autoThreshold: z.number().gt(0).max(1).optional(),
      /** Clear old results of tools that can be called again, and old images, at a threshold or after idling. */
      microcompact: z.boolean().optional(),
      /** Fraction of the effective context window at which old tool results are cleared. */
      microcompactThreshold: z.number().gt(0).max(1).optional(),
      /** Minutes without a model response after which old tool results are cleared; 0 turns it off. */
      microcompactIdleMinutes: z.number().int().nonnegative().optional(),
      /** Minimum history length before clearing old tool results and images. */
      microcompactMinMessages: PositiveInteger.optional(),
      /** Minimum length of a text tool result eligible for clearing. */
      microcompactMinChars: PositiveInteger.optional(),
      /** Output limit of the summary request, capped by the model's output budget. */
      summaryMaxTokens: PositiveInteger.optional(),
      /** Characters kept from the start and end of each tool result in the summary request. */
      summaryResultChars: z.number().int().min(4).optional(),
      /** Retries with earlier messages removed when the summary input exceeds the model window. Set to 0 to disable retries. */
      summaryTrimRetries: z.number().int().min(0).max(10).optional(),
      /** Maximum size in bytes of a file restored after a summary. */
      restoreFileBytes: z.number().int().positive().max(10_000_000).optional(),
      /** Recently read or changed files whose content follows a summary; 0 turns it off. */
      restoreFiles: z.number().int().nonnegative().optional(),
      /** Follow a summary with the unfinished plan items and the session's plan file. */
      restorePlan: z.boolean().optional(),
      /** Tokens of restored requests, files and plan. */
      restoreTokens: z.number().int().positive().optional(),
      /** Recent messages compaction keeps as they are. */
      keepRecentMessages: z.number().int().positive().optional(),
      contextWindow: z.number().int().positive().optional(),
    })
    .optional(),
  permissions: z
    .strictObject({
      mode: z.enum(["default", "plan", "auto"]).optional(),
      allow: Rules.optional(),
      deny: Rules.optional(),
      ask: Rules.optional(),
    })
    .optional(),
  sandbox: z.strictObject({ enabled: z.boolean().optional() }).optional(),
  hooks: z.strictObject({ ...Selection, enabled: z.boolean().optional() }).optional(),
  rules: z.strictObject(Selection).optional(),
  skills: z.strictObject({ ...Selection, listingBudgetChars: z.number().int().positive().optional() }).optional(),
  agents: z.strictObject(Selection).optional(),
  commands: z.strictObject(Selection).optional(),
  outputStyle: z.string().trim().min(1).optional(),
  mcpServers: z.strictObject(Selection).optional(),
  plugins: z.strictObject(Selection).optional(),
  features: z
    .strictObject({
      agentTeams: z.boolean().optional(),
      /** Task tracking a session starts with: the persistent task list or the session-only todo list. */
      tasks: z.enum(["task", "todo"]).optional(),
      /** Auto Mode asks the classifier about actions no rule decides; false asks the user instead. */
      autoModeClassifier: z.boolean().optional(),
      /** Remind the model of its unfinished plan after several tool rounds without a plan update. */
      planReminder: z.boolean().optional(),
      toolSearch: z.enum(["off", "auto", "on"]).optional(),
      toolSearchAutoThreshold: z.number().min(0).max(100).optional(),
      promptCaching: z.boolean().optional(),
      experimentalBetas: z.boolean().optional(),
      maxRetries: z.number().int().nonnegative().optional(),
      maxTurns: z.number().int().positive().optional(),
      retryInterruptedStreams: z.boolean().optional(),
      repeatedFailureLimit: z.union([z.literal(0), z.number().int().min(3)]).optional(),
      progressRecovery: z.boolean().optional(),
      /** Keep the first review before the separate reminder at ten rounds. */
      verificationReminderRounds: z.number().int().min(1).max(9).optional(),
      coerceToolInput: z.boolean().optional(),
      pairTruncatedCalls: z.boolean().optional(),
      subagentMaxTurns: z.number().int().positive().optional(),
    })
    .optional(),
  session: z.strictObject({ checkpoints: z.boolean().optional(), autoTitle: z.boolean().optional() }).optional(),
  trace: z.strictObject({ level: z.enum(["off", "summary", "full"]).optional() }).optional(),
});

export type HarnessSpec = z.infer<typeof HarnessSpecSchema>;

/** Top-level spec keys, one per component kind (plus `extends` and `description`). */
export type HarnessComponent = Exclude<keyof HarnessSpec, "extends" | "description">;
