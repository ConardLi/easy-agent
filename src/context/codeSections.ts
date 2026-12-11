/**
 * Prompt sections and context sources an SDK caller defines in code
 * (`definePromptSection`, `defineContextSource`). The runtime owns them: they
 * are registered once, when the runtime is created, and every session of the
 * runtime places them in the dynamic block of its system prompt.
 *
 * A section is evaluated when a session's prompt is built (`session`) or at
 * the start of every turn (`turn`); panels that show the prompt read what
 * the session last evaluated and never call the caller's function. An
 * evaluation that throws, returns something other than text, runs out of
 * time, or is cancelled leaves the section empty; text longer than the
 * section's budget is cut to it.
 */

import { pluginOffByAgent } from "../harness/resources.js";
import { currentRuntimeScope, defineRuntimeState } from "../state/runtimeScope.js";
import { renderingRequests } from "../trace/requestRender.js";
import type { PromptSectionSetting } from "../harness/prompt.js";
import type { PromptSection } from "./systemPrompt.js";

export type CodeSectionKind = "prompt_section" | "context_source";

/** When a section's text is produced: once per session prompt, or at the start of every turn. */
export type CodeSectionEvaluation = "session" | "turn";

/** What a section's function receives. */
export interface CodeSectionContext {
  /** Workspace directory of the session. */
  readonly cwd: string;
  /** The session the prompt is for; null while none is assigned. */
  readonly sessionId: string | null;
  /** Aborted when the turn is interrupted, the evaluation times out, or the runtime is disposed. */
  readonly signal: AbortSignal;
  /** The section's evaluation setting. */
  readonly evaluation: CodeSectionEvaluation;
  /** True while a request is rendered without being sent (`diffHarness` with a prompt). */
  readonly rendering: boolean;
}

export interface CodeSection {
  kind: CodeSectionKind;
  name: string;
  /** How `/context` and context updates label the section. */
  title: string;
  description: string;
  /** The section it follows: `instructions` (first), a built-in dynamic section, or another code section. */
  after?: string;
  evaluation: CodeSectionEvaluation;
  /** Characters of text (for a context source, of its content) the section may hold. */
  maxChars: number;
  timeoutMs: number;
  /** The fixed text of a prompt section defined with a string. */
  text?: string;
  /** Produces the text (a prompt section) or the content (a context source). */
  produce?: (context: CodeSectionContext) => unknown;
  /** Reports a failed or cut evaluation. */
  warn(message: string): void;
  /** The plugin whose extensions provide the section; absent for one the SDK caller defined. */
  pluginId?: string;
}

/** The first line of the text of a context source: its title. The content follows. */
export const contextSourceHeading = (title: string): string => `${title}:\n`;

/** Appended to text cut to its budget; part of the budget. */
export const CUT_NOTICE = "\n[cut to this section's size limit]";

const state = defineRuntimeState("codeSections", () => ({
  sections: [] as readonly CodeSection[],
  /** Sections from plugin extensions, replaced as a whole when plugins reload. */
  pluginSections: [] as readonly CodeSection[],
}));

/** The component id a request record gives the section's text. */
export const codeSectionComponent = (section: Pick<CodeSection, "kind" | "name">): string =>
  `${section.kind}:${section.name}`;

/**
 * The sections registered with this runtime, in registration order: the SDK
 * caller's, then those of plugin extensions the active Agent keeps.
 */
export function codeSections(): readonly CodeSection[] {
  const current = state();
  if (current.pluginSections.length === 0) return current.sections;
  return [...current.sections, ...current.pluginSections.filter((section) => !pluginOffByAgent(section.pluginId))];
}

export function codeSection(name: string): CodeSection | undefined {
  return codeSections().find((section) => section.name === name);
}

/** The sections the SDK caller registered with this runtime. */
export function sdkCodeSections(): readonly CodeSection[] {
  return state().sections;
}

/**
 * Replace the sections of plugin extensions. The caller checks the combined
 * list with `codeSectionProblems` first.
 */
export function setPluginCodeSections(sections: readonly CodeSection[]): void {
  state().pluginSections = Object.freeze([...sections]);
}

export interface CodeSectionAnchors {
  reserved: readonly string[];
  builtIn: readonly string[];
  top: string;
}

/**
 * Register the runtime's code sections, once, before the workspace loads.
 * Throws when a name is reserved (`reserved`, any letter case) or taken twice,
 * when `after` names nothing it may follow, or when `after` forms a cycle;
 * nothing is registered then.
 */
export function registerCodeSections(sections: readonly CodeSection[], anchors: CodeSectionAnchors): void {
  const current = state();
  if (current.sections.length > 0) throw new Error("Prompt sections are already registered for this runtime.");
  const problems = codeSectionProblems(sections, anchors);
  if (problems.length > 0) throw new Error(`${problems.join("; ")}.`);
  current.sections = Object.freeze([...sections]);
}

/**
 * Problems with a list of code sections: a reserved name (any letter case),
 * a name taken twice, an `after` that names nothing it may follow, and an
 * `after` cycle. Empty when the list can be registered.
 */
export function codeSectionProblems(sections: readonly CodeSection[], anchors: CodeSectionAnchors): string[] {
  const problems: string[] = [];
  const reserved = new Set(anchors.reserved.map((name) => name.toLowerCase()));
  const seen = new Map<string, string>();
  for (const section of sections) {
    const label = describeCodeSection(section);
    const key = section.name.toLowerCase();
    if (reserved.has(key)) problems.push(`${label}: the name is reserved for a built-in section or context source`);
    else if (seen.has(key)) problems.push(`${label}: ${seen.get(key)} has the same name`);
    else seen.set(key, label);
  }
  const names = new Set(sections.map((section) => section.name));
  const builtIn = new Set(anchors.builtIn);
  for (const section of sections) {
    const after = section.after;
    if (after === undefined) continue;
    if (after === section.name) problems.push(`${describeCodeSection(section)}: after names the section itself`);
    else if (after !== anchors.top && !builtIn.has(after) && !names.has(after)) {
      problems.push(`${describeCodeSection(section)}: after names no section: ${after}`);
    }
  }
  const afterOf = new Map(sections.map((section) => [section.name, section.after]));
  const reported = new Set<string>();
  for (const section of sections) {
    const path = [section.name];
    let next = afterOf.get(section.name);
    while (next !== undefined && names.has(next) && !path.includes(next)) {
      path.push(next);
      next = afterOf.get(next);
    }
    if (next !== section.name || path.length < 2) continue;
    const key = [...path].sort().join("\u0000");
    if (reported.has(key)) continue;
    reported.add(key);
    problems.push(`after forms a cycle: ${[...path, section.name].join(" → ")}`);
  }
  return problems;
}

export const describeCodeSection = (section: Pick<CodeSection, "kind" | "name">): string =>
  `${section.kind === "prompt_section" ? "prompt section" : "context source"} "${section.name}"`;

/**
 * The built-in dynamic sections followed by the code sections, in
 * registration order. A code section's text is its entry in `texts`, or empty
 * when it has none (not evaluated, turned off, or failed). Pass the result
 * with `codeSectionSettings()` to `arrangePromptSections`, which moves each
 * code section behind the section its `after` names.
 */
export function withCodeSections(
  builtIn: readonly PromptSection[],
  texts: ReadonlyMap<string, string>,
): PromptSection[] {
  return [
    ...builtIn,
    ...codeSections().map((section) => ({
      name: section.name,
      text: texts.get(section.name) ?? "",
      component: codeSectionComponent(section),
    })),
  ];
}

/**
 * The Agent's `prompt.sections` with each code section's `after` added where
 * the Agent does not place that section itself. The Agent's setting wins: it
 * can turn a code section off, replace its text, or move it.
 */
export function codeSectionSettings(
  settings: Readonly<Record<string, PromptSectionSetting>>,
): Record<string, PromptSectionSetting> {
  const merged: Record<string, PromptSectionSetting> = { ...settings };
  for (const section of codeSections()) {
    if (section.after === undefined) continue;
    const own = merged[section.name];
    if (own === false) continue;
    if (own === undefined || own === true) merged[section.name] = { after: section.after };
    else if (own.after === undefined) merged[section.name] = { ...own, after: section.after };
  }
  return merged;
}

export interface CodeEvaluationOptions {
  cwd: string;
  sessionId: string | null;
  /** Aborted when the turn is interrupted. */
  signal?: AbortSignal;
  /** `all` for a new session prompt; `turn` for the sections evaluated every turn. */
  which: "all" | "turn";
  /** Sections not to evaluate (the Agent turns them off or replaces their text); they get no text. */
  skip?: (name: string) => boolean;
}

export interface CodeEvaluation {
  /** Text per evaluated section: empty when the evaluation failed or gave nothing. */
  texts: Map<string, string>;
  /** The turn was interrupted while sections were evaluated; the texts are incomplete. */
  cancelled: boolean;
}

/** Evaluate the runtime's code sections, in parallel, each within its time limit. */
export async function evaluateCodeSections(options: CodeEvaluationOptions): Promise<CodeEvaluation> {
  const texts = new Map<string, string>();
  const wanted = codeSections().filter(
    (section) => (options.which === "all" || section.evaluation === "turn") && !options.skip?.(section.name),
  );
  if (wanted.length === 0) return { texts, cancelled: false };
  const runtimeSignal = currentRuntimeScope().signal;
  const outer = options.signal ? AbortSignal.any([options.signal, runtimeSignal]) : runtimeSignal;
  const rendering = renderingRequests();
  await Promise.all(
    wanted.map(async (section) => {
      texts.set(section.name, await evaluateOne(section, options, outer, rendering));
    }),
  );
  return { texts, cancelled: options.signal?.aborted === true };
}

class Cancelled extends Error {}
class TimedOut extends Error {}

async function evaluateOne(
  section: CodeSection,
  options: CodeEvaluationOptions,
  outer: AbortSignal,
  rendering: boolean,
): Promise<string> {
  if (section.text !== undefined) return section.text;
  if (outer.aborted || !section.produce) return "";
  const own = new AbortController();
  const signal = AbortSignal.any([outer, own.signal]);
  const context: CodeSectionContext = Object.freeze({
    cwd: options.cwd,
    sessionId: options.sessionId,
    signal,
    evaluation: section.evaluation,
    rendering,
  });
  let timer: NodeJS.Timeout | undefined;
  let stopWaiting = () => {};
  // A function that ignores the signal must not hold the turn: the evaluation
  // ends at the time limit or the interrupt, and what it returns later is dropped.
  const stopped = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new TimedOut());
      own.abort();
    }, section.timeoutMs);
    timer.unref?.();
    const onAbort = () => reject(new Cancelled());
    outer.addEventListener("abort", onAbort, { once: true });
    stopWaiting = () => outer.removeEventListener("abort", onAbort);
  });
  stopped.catch(() => {});
  const label = describeCodeSection(section);
  let returned: unknown;
  try {
    const produced = Promise.resolve().then(() => section.produce!(context));
    produced.catch(() => {});
    returned = await Promise.race([produced, stopped]);
  } catch (error) {
    if (error instanceof Cancelled) return "";
    section.warn(
      error instanceof TimedOut
        ? `${label} took longer than ${section.timeoutMs} ms and is left out.`
        : `${label} failed and is left out: ${error instanceof Error ? error.message : String(error)}`,
    );
    return "";
  } finally {
    clearTimeout(timer);
    stopWaiting();
  }
  const empty = returned === undefined || returned === null;
  if (!empty && typeof returned !== "string") {
    section.warn(`${label} returned ${typeof returned} instead of text and is left out.`);
    return "";
  }
  const body = empty ? "" : (returned as string).trim();
  if (!body) return "";
  const limited = withinBudget(body, section.maxChars);
  if (limited !== body) {
    section.warn(`${label} returned ${body.length} characters; it is cut to its limit of ${section.maxChars}.`);
  }
  return section.kind === "context_source" ? contextSourceHeading(section.title) + limited : limited;
}

/** `text`, or its start and the cut notice, within `maxChars` characters. */
export function withinBudget(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let end = maxChars - CUT_NOTICE.length;
  // Do not end on the first half of a surrogate pair.
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end).trimEnd() + CUT_NOTICE;
}
