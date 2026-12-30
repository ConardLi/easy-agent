import * as os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fitAgentMdFiles, formatAgentMdLeftOut, formatFittedAgentMd, listAgentMdFiles } from "./agentMd.js";
import { ruleOffByAgent } from "../harness/resources.js";
import { joinParts, type PromptPart } from "../utils/promptParts.js";
import {
  buildMemoryPromptInstructions,
  ensureMemoryDirExists,
  formatMemorySystemLocation,
  readMemoryEntrypoint,
  shouldIgnoreMemory,
} from "./memory/memdir.js";
import {
  buildMemoryAccessGuidance,
  buildMemoryExclusionGuidance,
  buildMemoryPersistenceBoundaryGuidance,
  buildMemoryTypeGuidance,
  buildMemoryValidationGuidance,
} from "./memory/memoryTypes.js";
import { formatSkillsSystemReminderParts } from "../services/skills/budget.js";
import { getModelVisibleSkills } from "../services/skills/registry.js";
import { formatAgentsSystemReminderParts } from "../agents/promptInjection.js";
import { listedHarnessAgents } from "../agents/overlay.js";
import { formatTeamSystemReminder } from "../agents/teamPromptInjection.js";
import { getAllAgents } from "../agents/registry.js";
import { getActiveOutputStyleConfig } from "../styles/registry.js";
import { harnessFor } from "../harness/active.js";
import { codeSectionSettings, codeSections, evaluateCodeSections, withCodeSections } from "./codeSections.js";
import {
  arrangePromptSections,
  type ContextSourceName,
  contextSourceLoaded,
  agentMdMaxChars,
  contextSourceOn,
  gitStatusMaxChars,
  identityText,
  instructionsText,
  keepsBuiltInText,
  promptSectionSettings,
} from "../harness/prompt.js";
import { harnessValue, type ResolvedHarness } from "../harness/resolve.js";
import {
  SYSTEM_PROMPT_DYNAMIC_END,
  SYSTEM_PROMPT_DYNAMIC_START,
  SYSTEM_PROMPT_STATIC_END,
  SYSTEM_PROMPT_STATIC_START,
} from "../constants/systemPromptMarkers.js";
import { childProcessEnvironment } from "../config/environment.js";

export { SYSTEM_PROMPT_DYNAMIC_END, SYSTEM_PROMPT_DYNAMIC_START, SYSTEM_PROMPT_STATIC_END, SYSTEM_PROMPT_STATIC_START };

const execFileAsync = promisify(execFile);

export interface RuntimeEnvironmentContext {
  cwd: string;
  date: string;
  os: string;
  gitBranch?: string;
  gitStatus?: string;
  /** `gitStatus` holds only the first part of a status too long to read whole. */
  gitStatusIncomplete?: boolean;
  gitRecentCommit?: string;
}

export interface BuildSystemPromptOptions {
  cwd: string;
  additionalInstructions?: string;
  userQuery?: string;
}

/** Named parts of the built-in dynamic system prompt block, in prompt order. */
export type PromptSectionName =
  | "output_style"
  | "language"
  | "environment"
  | "agent_md"
  | "memory"
  | "session_instructions"
  | "skills"
  | "agents"
  | "team";

/**
 * One dynamic section: a built-in one (`PromptSectionName`) or one the Agent
 * adds under its own name. `text` is empty when the section does not apply.
 */
export interface PromptSection {
  name: string;
  text: string;
  /** Fixed built-in guidance at the start of text, before any workspace data. */
  stablePrefix?: string;
  /** Component id of a section an SDK caller defined; `prompt_section:<name>` otherwise. */
  component?: string;
}

export interface CollectDynamicSectionsOptions {
  cwd: string;
  environment: RuntimeEnvironmentContext;
  additionalInstructions?: string;
  /** Leave the memory index out and say so (the user asked not to use memory). */
  ignoreMemory?: boolean;
  /**
   * The Agent whose prompt and context settings apply; resolved for `cwd`
   * when the key is absent. Undefined keeps the built-in sections as they are.
   */
  harness?: ResolvedHarness | undefined;
  /**
   * Text of the sections and sources the SDK caller defined, by name, as last
   * evaluated (see codeSections.ts). A defined section without an entry is
   * empty. Without code sections in the runtime this changes nothing.
   */
  codeTexts?: ReadonlyMap<string, string>;
}

/**
 * The Agent the prompt of `cwd` follows, with its settings files as they are
 * now. Undefined when it cannot be resolved; the prompt then uses the
 * built-in text and loads every context source.
 */
export function promptHarnessFor(cwd: string): Promise<ResolvedHarness | undefined> {
  return harnessFor(cwd, { current: true }).catch(() => undefined);
}

// Identity framing — always present, regardless of output style, unless the
// Agent replaces it (`prompt.identity`).
const IDENTITY_SECTIONS = [
  "You are Easy Agent, a terminal-native local coding assistant running inside the user's workspace.",
  "Treat the current working directory and explicitly configured additional directories as the file-tool boundary. Easy Agent exposes its plans directory when a plan file is required; memory, sessions, and other internal state are managed through dedicated runtime features.",
];

// Coding instructions — replaced by the Agent's `prompt.instructions`, and
// dropped when an output style sets keepCodingInstructions:false (the style
// then fully owns the agent's behaviour). Built-in styles keep them; only
// opt-out custom styles strip.
const CODING_INSTRUCTION_SECTIONS = [
  "Do the work with tools rather than describing it. Be concise, and do not narrate between tool calls.",
  "Before changing code, read the files involved and learn how the project already does things: how it builds, tests, imports, and formats. Use Read before editing or overwriting an existing file. Keep changes in place and within scope. Preserve existing behavior unless the user asks for a change.",
  "Use the dedicated tools for files: Read to read source files, Edit or MultiEdit instead of sed or awk, Write instead of echo or a heredoc, Grep instead of grep or rg, Glob instead of find. Use Bash to build, test, run programs, use git, and for anything else that needs a shell.",
  "For Easy Agent model settings, answer directly (Settings → Models, /model for this session). Use ModelInfo for current settings and ConnectModel for a requested connection. Never explore source, use shell, or edit settings for this. Check only the selected model, report the verified result, and stop on refusal.",
  "Put independent read-only calls in one response so they run in parallel. Wait for a result when the next call depends on it. For large files use Grep to locate relevant lines and Read with offset and limit to inspect them. Read gives the total line count. Narrow broad searches by path, pattern or file type.",
  "For complex work that needs tracking, use TodoWrite or TaskCreate and TaskUpdate when available. Keep one item in progress and update it as work proceeds. A single simple change needs no plan.",
  "Work in small, testable steps. When implementing a change, once you understand the target and its contract, make the first working change promptly. Split complex work across edits. Save optional experiments for after the first edit.",
  "Check each requirement against the actual result, including boundary cases and how the rules interact. When one rule applies in several places, share the logic and test each place it applies. For complex behavior, compare small cases with a simple independent check and exercise the stated size limits. Batch related checks together. Once the requirements are verified, stop unless a failure or a concrete risk needs investigation.",
  "Run relevant project tests, type checks or builds. Add a focused check for new behavior when existing tests miss it. Fix failures without weakening tests, skipping checks or hard-coding expected output. Report any failing or unverified checks before claiming completion.",
  "For derived results, compute from the source records with a tool when practical. Apply all constraints before comparing alternatives, including tie-breaks. Verify totals and critical cases independently against the inputs. Use assertions or compare actual and expected values directly. Printing output alone is not a check.",
  "On failure, inspect the error and change your approach.",
  "Do not commit, push, create or switch branches, or rewrite history (reset --hard, rebase, amend, force push) unless the user asks. Never discard changes you did not make.",
  "Ask the user only when the request is ambiguous in a way that changes the result, when the next step is destructive or reaches outside the workspace, or when you are blocked. Otherwise make a reasonable choice, state it, and continue.",
  "Follow the user's requested response format and disclosure limits. If they ask for only the result, return it directly without extra commentary or code fences unless requested. Otherwise briefly report what changed, how you verified it, and anything unfinished. Ground reasons and figures in the original inputs and latest corrections. Verify the final artifact independently of your proposed answer. Claim only what the checks actually establish.",
];

/** The built-in identity text, as one block; the prompt sends its paragraphs as separate parts. */
export const BUILT_IN_IDENTITY_TEXT = IDENTITY_SECTIONS.join("\n\n");
/** The built-in coding instructions, as one block; the prompt sends its paragraphs as separate parts. */
export const BUILT_IN_INSTRUCTIONS_TEXT = CODING_INSTRUCTION_SECTIONS.join("\n\n");

/** Instruction texts an Agent sent, so the prompt layout can tell them from identity text. */
const MAX_AGENT_INSTRUCTIONS = 64;
const agentInstructions = new Set<string>();

function rememberInstructions(text: string): void {
  agentInstructions.delete(text);
  agentInstructions.add(text);
  if (agentInstructions.size > MAX_AGENT_INSTRUCTIONS)
    agentInstructions.delete(agentInstructions.values().next().value!);
}

function getStaticPromptSections(
  keepCodingInstructions: boolean,
  identity: string | undefined,
  instructions: string | undefined,
): string[] {
  const identitySections = identity === undefined ? IDENTITY_SECTIONS : identity ? [identity] : [];
  if (!keepCodingInstructions) return [...identitySections];
  if (instructions === undefined) return [...identitySections, ...CODING_INSTRUCTION_SECTIONS];
  if (instructions) rememberInstructions(instructions);
  return instructions ? [...identitySections, instructions] : [...identitySections];
}

/** Output of `git status --short` read for the snapshot; a longer status is reported as incomplete. */
const GIT_STATUS_MAX_BUFFER = 1024 * 1024;

/** The stdout a failed `execFile` captured before it failed (for example on `maxBuffer`). */
function capturedStdout(error: unknown): string {
  const stdout = (error as { stdout?: unknown } | null)?.stdout;
  return typeof stdout === "string" ? stdout : Buffer.isBuffer(stdout) ? stdout.toString("utf8") : "";
}

async function getGitContext(
  cwd: string,
): Promise<Pick<RuntimeEnvironmentContext, "gitBranch" | "gitStatus" | "gitStatusIncomplete" | "gitRecentCommit">> {
  const env = childProcessEnvironment();
  const [branchResult, statusResult, logResult] = await Promise.allSettled([
    execFileAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd, env, maxBuffer: 32 * 1024 }),
    execFileAsync("git", ["status", "--short"], { cwd, env, maxBuffer: GIT_STATUS_MAX_BUFFER }),
    execFileAsync("git", ["log", "-1", "--pretty=format:%h %s"], { cwd, env, maxBuffer: 32 * 1024 }),
  ]);
  // Not a repository, or git is missing.
  if (branchResult.status === "rejected") return {};

  const context: Pick<
    RuntimeEnvironmentContext,
    "gitBranch" | "gitStatus" | "gitStatusIncomplete" | "gitRecentCommit"
  > = { gitBranch: branchResult.value.stdout.trim() };
  if (statusResult.status === "fulfilled") {
    context.gitStatus = statusResult.value.stdout.trim() || "clean";
  } else {
    // A status too long for the buffer keeps the complete lines read so far.
    const partial = capturedStdout(statusResult.reason);
    const complete = partial.slice(0, partial.lastIndexOf("\n") + 1).trim();
    if (complete) {
      context.gitStatus = complete;
      context.gitStatusIncomplete = true;
    }
  }
  const commit = logResult.status === "fulfilled" ? logResult.value.stdout.trim() : "";
  if (commit) context.gitRecentCommit = commit;
  return context;
}

/**
 * `git status --short` cut to whole lines within `maxChars`, followed by how
 * many lines were left out. `incomplete` says the status itself was cut
 * before it reached the prompt, so the total is a lower bound.
 */
export function boundedGitStatus(status: string, maxChars: number, incomplete = false): string {
  const lines = status.split("\n");
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    const cost = line.length + (kept.length > 0 ? 1 : 0);
    if (used + cost > maxChars) break;
    kept.push(line);
    used += cost;
  }
  if (kept.length === lines.length && !incomplete) return status;
  const total = incomplete ? `more than ${lines.length}` : String(lines.length);
  const shown = kept.length === 0 ? "none shown" : `${kept.length} shown`;
  return [
    ...kept,
    `(${total} changed paths, ${shown}; the list is cut to fit the prompt. Run git status to see all of them.)`,
  ].join("\n");
}

/** Local calendar date as YYYY-MM-DD. Day precision keeps the prompt stable within a day. */
export function getLocalDateString(now: Date = new Date()): string {
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${month}-${day}`;
}

export async function getRuntimeEnvironmentContext(
  cwd: string,
  now: Date = new Date(),
): Promise<RuntimeEnvironmentContext> {
  const git = await getGitContext(cwd);
  return {
    cwd,
    date: getLocalDateString(now),
    os: os.platform() + " " + os.release() + " (" + os.arch() + ")",
    ...git,
  };
}

function formatEnvironmentContext(context: RuntimeEnvironmentContext, harness: ResolvedHarness | undefined): string {
  const withEnvironment = !harness || contextSourceOn(harness, "environment");
  const withGit = !harness || contextSourceOn(harness, "git_status");
  if (!withEnvironment && !withGit) return "";
  const lines = ["Environment:"];
  if (withEnvironment) {
    lines.push(
      "- Current working directory: " + context.cwd,
      "- Today's date: " + context.date,
      "- Operating system: " + context.os,
    );
  }
  if (!withGit) return lines.join("\n");

  if (context.gitBranch) {
    lines.push("- Git branch at session start: " + context.gitBranch);
  }
  if (context.gitStatus) {
    lines.push(
      "- Git status at session start (a snapshot that is not updated during the session; run git to see the current state):\n" +
        boundedGitStatus(context.gitStatus, gitStatusMaxChars(harness), context.gitStatusIncomplete === true),
    );
  }
  if (context.gitRecentCommit) {
    lines.push("- Most recent commit at session start: " + context.gitRecentCommit);
  }

  return lines.join("\n");
}

/**
 * Static block: identity plus coding instructions. Changes only when the
 * Agent's identity or instructions text changes or the active output style
 * toggles `keepCodingInstructions`.
 */
export function buildStaticSystemParts(harness?: ResolvedHarness): string[] {
  // Output style reshapes HOW the agent answers. A non-null
  // config means a non-default style is active; keepCodingInstructions
  // decides whether the base coding guidance survives.
  const activeStyle = getActiveOutputStyleConfig();
  const keepCodingInstructions = !activeStyle || activeStyle.keepCodingInstructions !== false;
  return [
    SYSTEM_PROMPT_STATIC_START,
    ...getStaticPromptSections(
      keepCodingInstructions,
      harness ? identityText(harness) : undefined,
      harness ? instructionsText(harness) : undefined,
    ),
    SYSTEM_PROMPT_STATIC_END,
  ];
}

/** Keep project data in its original order. Only move fixed built-in text
 * ahead of the first variable byte. Rendering and tracing use the same split. */
function dynamicBlocks(sections: readonly PromptSection[]): PromptPart[][] {
  const leading: PromptPart[][] = [];
  const body: PromptPart[][] = [];
  for (const section of sections) {
    if (!section.text) continue;
    const parts = partsOfSection(section).map((part) => ({ ...part }));
    const prefix = section.stablePrefix;
    if (prefix && parts[0]!.text.startsWith(prefix + "\n\n")) {
      leading.push([{ component: parts[0]!.component, text: prefix }]);
      parts[0]!.text = parts[0]!.text.slice(prefix.length + 2);
    }
    body.push(parts);
  }
  return [...leading, ...body];
}

/** Join the static block and the non-empty dynamic sections into prompt parts. */
export function assembleSystemPrompt(staticParts: string[], sections: readonly PromptSection[]): string[] {
  return [
    ...staticParts,
    SYSTEM_PROMPT_DYNAMIC_START,
    ...dynamicBlocks(sections).map(joinParts),
    SYSTEM_PROMPT_DYNAMIC_END,
  ];
}

/**
 * The prompt `renderSystemPrompt(assembleSystemPrompt(staticParts, sections))`
 * in parts with their components, in order: the block markers, the identity
 * and coding instructions of the static block, and the non-empty dynamic
 * sections, split further into rule files, the memory index, and the skills
 * and sub-agents they list. Joined, the parts are the prompt; the blank line
 * between two parts counts toward the first.
 */
export function systemPromptLayout(staticParts: readonly string[], sections: readonly PromptSection[]): PromptPart[] {
  const markers = new Set([
    SYSTEM_PROMPT_STATIC_START,
    SYSTEM_PROMPT_STATIC_END,
    SYSTEM_PROMPT_DYNAMIC_START,
    SYSTEM_PROMPT_DYNAMIC_END,
  ]);
  const instructions = new Set(CODING_INSTRUCTION_SECTIONS);
  const staticComponent = (text: string) =>
    markers.has(text)
      ? "prompt:marker"
      : instructions.has(text) || agentInstructions.has(text)
        ? "prompt_section:instructions"
        : "prompt_section:identity";
  const blocks: PromptPart[][] = [
    ...staticParts.map((text) => [{ component: staticComponent(text), text }]),
    [{ component: "prompt:marker", text: SYSTEM_PROMPT_DYNAMIC_START }],
    ...dynamicBlocks(sections),
    [{ component: "prompt:marker", text: SYSTEM_PROMPT_DYNAMIC_END }],
  ];
  blocks.forEach((block, index) => {
    if (index < blocks.length - 1) block.at(-1)!.text += "\n\n";
  });
  return blocks.flat();
}

/**
 * Build a complete system prompt from the current workspace state. The main
 * session uses `createSessionPromptContext` instead, which keeps this prompt
 * fixed for the session and reports later changes separately.
 */
export async function buildSystemPrompt(options: BuildSystemPromptOptions): Promise<string[]> {
  const { staticParts, sections } = await collectSystemPrompt(options);
  return assembleSystemPrompt(staticParts, sections);
}

/**
 * `buildSystemPrompt` as one text, with its parts and their components (for
 * `describeSystemPrompt`). Sub-agents that run as an Agent use it.
 */
export async function buildSystemPromptWithLayout(
  options: BuildSystemPromptOptions,
): Promise<{ text: string; layout: PromptPart[] }> {
  const { staticParts, sections } = await collectSystemPrompt(options);
  return {
    text: renderSystemPrompt(assembleSystemPrompt(staticParts, sections)),
    layout: systemPromptLayout(staticParts, sections),
  };
}

async function collectSystemPrompt(
  options: BuildSystemPromptOptions,
): Promise<{ staticParts: string[]; sections: PromptSection[] }> {
  const ignoreMemory = options.userQuery ? shouldIgnoreMemory(options.userQuery) : false;
  const [environment, harness] = await Promise.all([
    getRuntimeEnvironmentContext(options.cwd),
    promptHarnessFor(options.cwd),
  ]);
  const code =
    codeSections().length > 0
      ? await evaluateCodeSections({
          cwd: options.cwd,
          sessionId: null,
          which: "all",
          skip: (name) => !keepsBuiltInText(harness, name),
        })
      : undefined;
  const sections = await collectDynamicSections({
    cwd: options.cwd,
    environment,
    additionalInstructions: options.additionalInstructions,
    ignoreMemory,
    harness,
    ...(code ? { codeTexts: code.texts } : {}),
  });
  return { staticParts: buildStaticSystemParts(harness), sections };
}

/**
 * Every dynamic section in prompt order, including empty ones, so callers can
 * compare two collections section by section. The Agent's `prompt.sections`
 * decides which sections are left out, replaced, added, and where they go;
 * its `context` settings decide which sources the built-in sections load.
 */
export async function collectDynamicSections(options: CollectDynamicSectionsOptions): Promise<PromptSection[]> {
  const ignoreMemory = options.ignoreMemory === true;
  const harness = "harness" in options ? options.harness : await promptHarnessFor(options.cwd);
  // A section the Agent turns off or replaces never shows its built-in text, so its sources are not read.
  const loads = (source: ContextSourceName) => contextSourceLoaded(harness, source);

  const withMemory = keepsBuiltInText(harness, "memory");
  const memoryDir = withMemory ? await ensureMemoryDirExists(options.cwd) : "";
  const [agentMdFiles, memoryEntrypoint] = await Promise.all([
    loads("agent_md") ? listAgentMdFiles(options.cwd) : Promise.resolve([]),
    ignoreMemory || !loads("memory") || (harness && ruleOffByAgent("memory", harness))
      ? Promise.resolve(null)
      : readMemoryEntrypoint(options.cwd),
  ]);
  const loadedAgentMd = agentMdFiles.filter(
    (file) => !file.excluded && !(harness && ruleOffByAgent(file.filePath, harness)),
  );
  const language = harness ? harnessValue<string | undefined>(harness, "prompt.language") : undefined;
  const activeStyle = getActiveOutputStyleConfig();

  const guidance = withMemory
    ? [
        ...buildMemoryPromptInstructions(),
        ...buildMemoryTypeGuidance(),
        ...buildMemoryExclusionGuidance(),
        ...buildMemoryAccessGuidance(),
        ...buildMemoryValidationGuidance(),
        ...buildMemoryPersistenceBoundaryGuidance(),
      ]
        .filter(Boolean)
        .join("\n\n")
    : "";
  // Custom section placement is authoritative, including SDK insertions.
  const settings = harness ? promptSectionSettings(harness) : {};
  const customMemory =
    Object.hasOwn(settings, "memory") ||
    Object.values(settings).some((s) => typeof s === "object" && s.after === "memory");
  const split = guidance && !codeSections().length && !customMemory;
  const location = withMemory ? formatMemorySystemLocation(memoryDir) : [];
  const memorySections = (split ? [guidance, ...location] : [...location, guidance]).filter(Boolean);
  if (withMemory && ignoreMemory)
    memorySections.push("Memory is disabled for this turn because the user asked not to use it.");
  const memoryParts: PromptPart[] = memorySections.length
    ? [{ component: "prompt_section:memory", text: memorySections.join("\n\n") }]
    : [];
  if (withMemory && memoryEntrypoint) {
    memoryParts.push(
      { component: "prompt_section:memory", text: `${memoryParts.length ? "\n\n" : ""}Memory index:\n` },
      { component: "rule:memory", text: memoryEntrypoint },
    );
  }
  const fittedAgentMd = fitAgentMdFiles(loadedAgentMd, agentMdMaxChars(harness));
  const leftOut = formatAgentMdLeftOut(fittedAgentMd);
  const agentMdParts: PromptPart[] =
    fittedAgentMd.loaded.length || leftOut
      ? [
          { component: "prompt_section:agent_md", text: "Project memory (AGENT.md):\n" },
          ...fittedAgentMd.loaded.map((entry, index) => ({
            component: `rule:${entry.file.filePath}`,
            text: formatFittedAgentMd(entry) + (index < fittedAgentMd.loaded.length - 1 || leftOut ? "\n\n" : ""),
          })),
          ...(leftOut ? [{ component: "prompt_section:agent_md", text: leftOut }] : []),
        ]
      : [];

  // Skill discovery listing — see skills/budget.ts for the budget logic.
  // Wrapped as a <system-reminder> block (not a top-level instruction) so the
  // model treats it as ambient context that may or may not apply this turn.
  // Conditional skills (frontmatter `paths`) only appear here AFTER they've
  // been promoted in by activateConditionalSkillsForPaths(); see
  // skills/conditional.ts.
  const skillsParts = loads("skills") ? formatSkillsSystemReminderParts(getModelVisibleSkills(harness)) : [];

  // Agents discovery listing — same pattern as skills. Tells the model
  // which `subagent_type` values it can pass to the Agent tool. The
  // registry is populated at startup by bootstrapAgents() in cli.ts.
  // Agents from `harnesses` are listed only when the Agent's agents.include names them.
  const agentsParts = loads("agents")
    ? formatAgentsSystemReminderParts([
        ...getAllAgents(harness),
        ...(harness ? await listedHarnessAgents(options.cwd, harness) : []),
      ])
    : [];

  // Agent Teams reminder — appears only when the feature flag
  // is on AND a team is currently active. The model already sees the
  // TeamCreate/TeamDelete/SendMessage tool schemas when the flag is on;
  // this block adds the workflow guidance source bakes into
  // `teammatePromptAddendum.ts`. We intentionally show it ONLY while a
  // team is active so the model doesn't drown in team-coordination
  // instructions during a single-agent conversation.
  const teamReminder = formatTeamSystemReminder();

  // The active output-style prompt, injected as a labelled
  // section. Placed in the dynamic block (not static) because the user can
  // flip styles at runtime via /output-style; the session prompt context
  // announces such a change at the end of the conversation.
  const outputStyleSection = activeStyle ? `# Output Style: ${activeStyle.name}\n${activeStyle.prompt}` : "";

  // Preferred response language (settings `language`). Dynamic so a runtime
  // change takes effect next turn. Phrased as an instruction, not a hard
  // constraint on tool I/O — code/identifiers stay as-is.
  const languageSection = language
    ? `Respond to the user in ${language}, unless they explicitly ask for another language. Keep code, file paths, and identifiers unchanged.`
    : "";

  const builtIn: PromptSection[] = [
    { name: "output_style", text: outputStyleSection },
    { name: "language", text: languageSection },
    { name: "environment", text: formatEnvironmentContext(options.environment, harness) },
    { name: "agent_md", text: withParts(agentMdParts) },
    { name: "memory", text: withParts(memoryParts), ...(split ? { stablePrefix: guidance } : {}) },
    {
      name: "session_instructions",
      text: options.additionalInstructions ? "Session instructions:\n" + options.additionalInstructions : "",
    },
    { name: "skills", text: withParts(skillsParts) },
    { name: "agents", text: withParts(agentsParts) },
    { name: "team", text: teamReminder },
  ];
  if (codeSections().length === 0) {
    return harness ? arrangePromptSections(builtIn, promptSectionSettings(harness)) : builtIn;
  }
  // Sections an SDK caller defined follow the section their `after` names; the
  // Agent's prompt.sections applies to them as to the built-in ones.
  return arrangePromptSections(
    withCodeSections(builtIn, options.codeTexts ?? new Map()),
    codeSectionSettings(harness ? promptSectionSettings(harness) : {}),
  );
}

// ─── Section parts ──────────────────────────────────────────────────────

const MAX_SECTION_PARTS = 64;
const sectionParts = new Map<string, readonly PromptPart[]>();

/** Join `parts` into a section's text and remember them for `systemPromptLayout`. */
function withParts(parts: readonly PromptPart[]): string {
  const text = joinParts(parts);
  if (parts.length > 1) {
    sectionParts.delete(text);
    sectionParts.set(text, parts);
    if (sectionParts.size > MAX_SECTION_PARTS) sectionParts.delete(sectionParts.keys().next().value!);
  }
  return text;
}

/**
 * The parts of a section: the rule files of the project memory section, the
 * memory index, one per listed skill or sub-agent. A section whose text is
 * not the joined parts (the Agent replaced it) is one part.
 */
function partsOfSection(section: PromptSection): readonly PromptPart[] {
  const parts = sectionParts.get(section.text);
  return parts && joinParts(parts) === section.text
    ? parts
    : [{ component: section.component ?? `prompt_section:${section.name}`, text: section.text }];
}

export function renderSystemPrompt(parts: string[]): string {
  return parts.join("\n\n");
}
