/**
 * Session-stable system prompt.
 *
 * Providers cache the request prefix (tools, system prompt, then messages)
 * and only reuse it while it stays byte-identical. Rebuilding the system
 * prompt every turn, with a clock value or a fresh `git status` in it, makes
 * every new user message re-process the whole conversation at full price.
 *
 * This module builds the system prompt once per session and keeps it fixed:
 *
 *   - The environment section (cwd, date, OS, git) is a snapshot taken when
 *     the prompt is built. The date has day precision; git is labelled as a
 *     session-start snapshot.
 *   - The other dynamic sections (output style, language, AGENT.md, memory
 *     index, skills, agents, team) are re-read every turn and compared with
 *     what the model last saw. Changed or removed sections are reported in a
 *     context update that the caller appends to the conversation tail, so the
 *     cached prefix stays intact.
 *   - A new calendar day is announced the same way.
 *   - A user opting out of memory replaces only that turn's memory section.
 *     Index edits wait for the next regular turn, as do first-time reads.
 *   - A change to the static block (an output style that drops the coding
 *     instructions) rebuilds the prompt, because that block cannot be patched
 *     from the tail.
 *   - Explicit Harness composition changes rebuild it too: excluded sources
 *     must stop appearing in the system prompt on the next turn.
 *
 * `reset()` drops the snapshot; the next turn builds a fresh prompt. Callers
 * reset after /clear, compaction, and session restore, when the conversation
 * prefix is rebuilt anyway and earlier context updates may be gone.
 */

import { CONTEXT_UPDATE_MARKER } from "../constants/systemPromptMarkers.js";
import type { ResolvedHarness } from "../harness/resolve.js";
import { shouldIgnoreMemory } from "./memory/memdir.js";
import { describeSystemPrompt } from "../trace/requestTrace.js";
import { keepsBuiltInText } from "../harness/prompt.js";
import { codeSection, codeSections, evaluateCodeSections } from "./codeSections.js";
import {
  assembleSystemPrompt,
  buildStaticSystemParts,
  collectDynamicSections,
  getLocalDateString,
  getRuntimeEnvironmentContext,
  promptHarnessFor,
  renderSystemPrompt,
  systemPromptLayout,
  type PromptSection,
  type PromptSectionName,
  type RuntimeEnvironmentContext,
} from "./systemPrompt.js";

export { CONTEXT_UPDATE_MARKER };

const SECTION_TITLES: Record<PromptSectionName, string> = {
  output_style: "Output style",
  language: "Response language",
  environment: "Environment",
  agent_md: "Project memory (AGENT.md)",
  memory: "Memory",
  session_instructions: "Session instructions",
  skills: "Available skills",
  agents: "Available sub-agents",
  team: "Agent team",
};

/** A section the SDK caller defines has its own title; one the Agent adds is titled by its name. */
const sectionTitle = (name: string): string =>
  SECTION_TITLES[name as PromptSectionName] ?? codeSection(name)?.title ?? name;

export interface PreparedTurnContext {
  /** System prompt parts for this turn's requests. */
  systemParts: string[];
  /** Context update to append before the user's message, or null when nothing changed. */
  update: string | null;
}

export interface SessionPromptContext {
  /** Advance to a new user turn: returns the system prompt and any context update. */
  prepareTurn(options?: { userQuery?: string; signal?: AbortSignal }): Promise<PreparedTurnContext>;
  /** The system prompt the next request would use, without advancing tracked state. */
  peekSystemParts(): Promise<string[]>;
  /**
   * The same prompt with the dynamic sections it was assembled from. Never
   * evaluates sections the SDK caller defined: before the first turn they
   * are empty here.
   */
  peek(): Promise<{ systemParts: string[]; sections: PromptSection[] }>;
  /** Drop the snapshot so the next turn builds a fresh system prompt. */
  reset(): void;
}

interface Snapshot {
  composition: string;
  environment: RuntimeEnvironmentContext;
  staticParts: string[];
  systemParts: string[];
  /** Dynamic sections in `systemParts`, as built. */
  sections: PromptSection[];
  /** The first regular turn's memory section, restored after a one-turn opt-out. */
  memoryPrefix?: PromptSection;
  /** Section text as the model last saw it, from the prompt or a later update. */
  seen: Map<string, string>;
  /** Last date the model was told about. */
  seenDate: string;
  /** Text of the SDK caller's sections as last evaluated. */
  codeTexts: Map<string, string>;
}

export interface SessionPromptContextOptions {
  cwd: string;
  additionalInstructions?: string;
  now?: () => Date;
  /** The session the prompt is for, as the SDK caller's sections see it. */
  sessionId?: () => string | null;
}

/** Only composition settings invalidate the prefix; ordinary file edits still use tail updates. */
function compositionOf(harness: ResolvedHarness | undefined): string {
  return JSON.stringify(
    Object.entries(harness?.values ?? {})
      .filter(([key]) => key === "prompt.sections" || /^(context|skills|agents|plugins|rules)\./.test(key))
      .map(([key, entry]) => [key, entry.value])
      .sort(([a], [b]) => String(a).localeCompare(String(b))),
  );
}

export function createSessionPromptContext(options: SessionPromptContextOptions): SessionPromptContext {
  const now = options.now ?? (() => new Date());
  let snapshot: Snapshot | null = null;

  const collect = (
    environment: RuntimeEnvironmentContext,
    harness: ResolvedHarness | undefined,
    codeTexts: ReadonlyMap<string, string>,
    ignoreMemory: boolean,
  ): Promise<PromptSection[]> =>
    collectDynamicSections({
      cwd: options.cwd,
      environment,
      additionalInstructions: options.additionalInstructions,
      harness,
      codeTexts,
      ignoreMemory,
    });

  /**
   * Evaluate the SDK caller's sections: all of them for a new prompt, the
   * per-turn ones otherwise. A section the Agent turns off or replaces is not
   * evaluated. `cancelled` when the turn was interrupted meanwhile.
   */
  const evaluate = (harness: ResolvedHarness | undefined, which: "all" | "turn", signal?: AbortSignal) =>
    evaluateCodeSections({
      cwd: options.cwd,
      sessionId: options.sessionId?.() ?? null,
      which,
      ...(signal ? { signal } : {}),
      skip: (name) => !keepsBuiltInText(harness, name),
    });

  async function build(
    harness: ResolvedHarness | undefined,
    codeTexts = new Map<string, string>(),
    ignoreMemory = false,
  ): Promise<Snapshot> {
    const environment = await getRuntimeEnvironmentContext(options.cwd, now());
    const staticParts = buildStaticSystemParts(harness);
    const sections = await collect(environment, harness, codeTexts, ignoreMemory);
    const systemParts = assembleSystemPrompt(staticParts, sections);
    return {
      composition: compositionOf(harness),
      environment,
      staticParts,
      systemParts,
      sections,
      memoryPrefix: ignoreMemory ? undefined : sections.find((section) => section.name === "memory"),
      seen: new Map(sections.map((section) => [section.name, section.text])),
      seenDate: environment.date,
      codeTexts,
    };
  }

  /** Tell request records which component each part of the turn's prompt comes from. */
  function describe(built: Snapshot): void {
    describeSystemPrompt(renderSystemPrompt(built.systemParts), systemPromptLayout(built.staticParts, built.sections));
  }

  async function peek(): Promise<{ systemParts: string[]; sections: PromptSection[] }> {
    if (!snapshot && codeSections().length > 0) {
      // A preview without the SDK caller's sections: showing it must not run
      // them, and the first turn must still build its prompt with them.
      const preview = await build(await promptHarnessFor(options.cwd));
      return { systemParts: preview.systemParts, sections: preview.sections };
    }
    snapshot ??= await build(await promptHarnessFor(options.cwd));
    return { systemParts: snapshot.systemParts, sections: snapshot.sections };
  }

  return {
    async prepareTurn(turn = {}) {
      const ignoreMemory = turn.userQuery ? shouldIgnoreMemory(turn.userQuery) : false;
      const ignoreMemoryNote = ignoreMemory
        ? "The user asked not to use memory for this turn. Do not read or rely on the memory index when answering."
        : null;
      // One read of the Agent per turn, so the static block and the sections agree.
      const harness = await promptHarnessFor(options.cwd);

      if (
        !snapshot ||
        snapshot.composition !== compositionOf(harness) ||
        !sameParts(snapshot.staticParts, buildStaticSystemParts(harness))
      ) {
        const code = await evaluate(harness, "all", turn.signal);
        const built = await build(harness, code.texts, ignoreMemory);
        describe(built);
        // An interrupted turn sends nothing; the next one builds the prompt again.
        snapshot = code.cancelled ? null : built;
        return {
          systemParts: built.systemParts,
          update: formatUpdate(ignoreMemoryNote ? [["Memory", ignoreMemoryNote]] : []),
        };
      }

      const entries: Array<[string, string]> = [];
      const today = getLocalDateString(now());
      if (today !== snapshot.seenDate) {
        entries.push(["Date", `Today's date is now ${today}.`]);
        snapshot.seenDate = today;
      }
      const code = await evaluate(harness, "turn", turn.signal);
      // An interrupted evaluation keeps what the model last saw.
      if (!code.cancelled) for (const [name, text] of code.texts) snapshot.codeTexts.set(name, text);
      const current = await collect(snapshot.environment, harness, snapshot.codeTexts, ignoreMemory);
      // Preserve all other cached sections (including session-scoped SDK text).
      // Never deliver an index change in a tail update on an opted-out turn.
      const memory = current.find((section) => section.name === "memory");
      if (memory && !ignoreMemory && !snapshot.memoryPrefix) {
        snapshot.memoryPrefix = memory;
        snapshot.seen.set("memory", memory.text);
      }
      const selected = ignoreMemory ? memory : snapshot.memoryPrefix;
      if (selected && snapshot.sections.find((section) => section.name === "memory")?.text !== selected.text) {
        snapshot.sections = snapshot.sections.map((section) => (section.name === "memory" ? selected : section));
        snapshot.systemParts = assembleSystemPrompt(snapshot.staticParts, snapshot.sections);
      }
      const currentNames = new Set(current.map((section) => section.name));
      // A section the Agent no longer adds is reported as removed.
      const gone = [...snapshot.seen.keys()]
        .filter((name) => !currentNames.has(name))
        .map((name) => ({ name, text: "" }));
      for (const section of [...current, ...gone]) {
        if (section.name === "environment" || (ignoreMemory && section.name === "memory")) continue;
        const previous = snapshot.seen.get(section.name) ?? "";
        if (section.text === previous) continue;
        entries.push([
          sectionTitle(section.name),
          section.text || "This section no longer applies. Disregard the earlier version.",
        ]);
        snapshot.seen.set(section.name, section.text);
      }
      if (ignoreMemoryNote) entries.push(["Memory", ignoreMemoryNote]);
      describe(snapshot);
      return { systemParts: snapshot.systemParts, update: formatUpdate(entries) };
    },

    async peekSystemParts() {
      return (await peek()).systemParts;
    },

    peek,

    reset() {
      snapshot = null;
    },
  };
}

/** A hidden context message telling the model about a change it did not make itself. */
export function formatContextNote(notes: readonly string[]): string {
  return `${CONTEXT_UPDATE_MARKER}\n<system-reminder>\n${notes.join("\n\n")}\n</system-reminder>`;
}

function sameParts(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((part, index) => part === b[index]);
}

function formatUpdate(entries: Array<[string, string]>): string | null {
  if (entries.length === 0) return null;
  const body = entries.map(([title, text]) => `## ${title}\n${text}`).join("\n\n");
  return (
    `${CONTEXT_UPDATE_MARKER}\n<system-reminder>\n` +
    "The session context changed after the system prompt was written. " +
    "Where a section below differs from the system prompt, follow the version below.\n\n" +
    `${body}\n</system-reminder>`
  );
}
