/**
 * Prompt sections and context sources an SDK caller adds to a runtime
 * (`eagent/sdk/experimental`).
 *
 * `definePromptSection()` and `defineContextSource()` validate a definition
 * and return a handle; the runtime created with `promptSections` and
 * `contextSources` owns them. Every session of that runtime places their
 * text in the dynamic block of its system prompt, where the Agent's
 * `prompt.sections` can turn them off, replace their text, or move them like
 * built-in sections. A prompt section is instruction text; a context source
 * is content the session should know about, shown under its title.
 *
 * The functions run in this Node process as trusted code. What they return is
 * text in the prompt and nothing else: it cannot change permissions, tools,
 * or the Agent's settings. A failed, late, or cancelled evaluation leaves the
 * section out; text over the section's budget is cut to it.
 */

import { CONTEXT_SOURCES, DYNAMIC_SECTIONS } from "../harness/prompt.js";
import {
  type CodeSection,
  type CodeSectionContext,
  type CodeSectionEvaluation,
  CUT_NOTICE,
  registerCodeSections,
} from "../context/codeSections.js";
import { AgentSdkError } from "./errors.js";
import type { RuntimeLogger } from "./types.js";

export type PromptEvaluation = CodeSectionEvaluation;
export type PromptSectionContext = CodeSectionContext;

/** What a section's function may return: text, or nothing to leave the section out this time. */
export type PromptText = string | null | undefined;

interface SharedDefinition {
  /** Starts with a letter; letters, digits, `_`, `-`; at most 64 characters. Not a built-in section's name. */
  name: string;
  /** How `/context`, the inventory, and context updates label it. Default: the name. */
  title?: string;
  /** What it holds, for the inventory and `/harness`. */
  description?: string;
  /**
   * The section it follows: `instructions` (first in the dynamic block), a
   * built-in dynamic section such as `environment` or `agent_md`, or another
   * section or source given to the same runtime. Default: after the
   * built-in sections, in the order given.
   */
  after?: string;
  /**
   * `session` (default): evaluated when a session's prompt is built, again
   * after `/clear`, compaction, or a resume. `turn`: evaluated at the start
   * of every turn; a changed result reaches the model as a context update at
   * the end of the conversation, so the cached prompt prefix stays valid.
   */
  evaluation?: PromptEvaluation;
  /** Characters the text (for a source, its content) may hold; longer text is cut to it. Default 4,000. */
  maxChars?: number;
  /** Milliseconds an evaluation may take; a later result is dropped. Default 5,000. */
  timeoutMs?: number;
}

export interface PromptSectionDefinition extends SharedDefinition {
  /** Fixed text, or a function that returns it. */
  text: string | ((context: PromptSectionContext) => PromptText | Promise<PromptText>);
}

export interface ContextSourceDefinition extends SharedDefinition {
  /** Returns the content; the prompt shows it under `title`. */
  load(context: PromptSectionContext): PromptText | Promise<PromptText>;
}

interface DefinedSection {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly after?: string;
  readonly evaluation: PromptEvaluation;
  readonly maxChars: number;
  readonly timeoutMs: number;
}

/** A validated prompt section, to pass in `createAgentRuntime({ promptSections })`. */
export interface DefinedPromptSection extends DefinedSection {
  readonly kind: "prompt_section";
  /** The text of a section defined with fixed text. */
  readonly text?: string;
}

/** A validated context source, to pass in `createAgentRuntime({ contextSources })`. */
export interface DefinedContextSource extends DefinedSection {
  readonly kind: "context_source";
}

type Stored = Omit<CodeSection, "warn">;

const definitions = new WeakMap<object, Stored>();

const NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
/** A section name, or `<plugin>:<name>` for a section of a plugin extension. */
const AFTER = /^(?:[A-Za-z0-9][A-Za-z0-9_-]*:)?[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const DEFAULT_MAX_CHARS = 4_000;
const MAX_MAX_CHARS = 200_000;
const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_TIMEOUT_MS = 60_000;
const TOP = "instructions";
const STATIC_SECTIONS = ["identity", TOP];
const BUILT_IN_SECTIONS = Object.keys(DYNAMIC_SECTIONS);
/** Names a code section cannot take: built-in sections and built-in context sources. */
const RESERVED = [...STATIC_SECTIONS, ...BUILT_IN_SECTIONS, ...CONTEXT_SOURCES.map((source) => source.name)];
const SHARED_KEYS = ["name", "title", "description", "after", "evaluation", "maxChars", "timeoutMs"];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

const isText = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";
const oneLine = (text: string): string => text.trim().replace(/\s+/g, " ");

function validate(
  kind: CodeSection["kind"],
  definition: unknown,
  ownKey: "text" | "load",
): { stored: Stored; handle: DefinedPromptSection | DefinedContextSource } {
  // Read every field once: a getter cannot answer differently after validation.
  const raw: Record<string, unknown> = isPlainObject(definition) ? { ...definition } : {};
  const noun = kind === "prompt_section" ? "prompt section" : "context source";
  const label = typeof raw.name === "string" && raw.name ? `${noun} "${raw.name}"` : noun;
  const problems: string[] = [];
  if (!isPlainObject(definition)) problems.push("the definition must be an object");
  for (const key of Object.keys(raw)) {
    if (key !== ownKey && !SHARED_KEYS.includes(key)) problems.push(`unknown field "${key}"`);
  }

  const name = raw.name;
  if (typeof name !== "string" || !NAME.test(name)) {
    problems.push("name must start with a letter and use at most 64 letters, digits, underscores, or hyphens");
  } else if (RESERVED.includes(name.toLowerCase())) {
    problems.push(`name "${name}" is reserved for a built-in section or context source`);
  }
  if (raw.title !== undefined && !isText(raw.title)) problems.push("title must be text");
  if (raw.description !== undefined && !isText(raw.description)) problems.push("description must be text");
  if (raw.after !== undefined && (typeof raw.after !== "string" || !AFTER.test(raw.after))) {
    problems.push("after must name a section");
  } else if (raw.after === "identity") {
    problems.push('after cannot name "identity"; use "instructions" to come first in the dynamic block');
  } else if (raw.after !== undefined && raw.after === name) {
    problems.push("after names the section itself");
  }
  const evaluation = raw.evaluation ?? "session";
  if (evaluation !== "session" && evaluation !== "turn") problems.push('evaluation must be "session" or "turn"');
  const maxChars = raw.maxChars ?? DEFAULT_MAX_CHARS;
  if (
    !Number.isSafeInteger(maxChars) ||
    (maxChars as number) <= CUT_NOTICE.length ||
    (maxChars as number) > MAX_MAX_CHARS
  ) {
    problems.push(`maxChars must be an integer from ${CUT_NOTICE.length + 1} to ${MAX_MAX_CHARS}`);
  }
  const timeoutMs = raw.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || (timeoutMs as number) <= 0 || (timeoutMs as number) > MAX_TIMEOUT_MS) {
    problems.push(`timeoutMs must be an integer from 1 to ${MAX_TIMEOUT_MS}`);
  }

  const own = raw[ownKey];
  let text: string | undefined;
  if (kind === "prompt_section" && typeof own === "string") {
    text = own.trim();
    if (!text) problems.push("text must not be empty");
    else if (Number.isSafeInteger(maxChars) && text.length > (maxChars as number)) {
      problems.push(`text has ${text.length} characters, more than maxChars (${String(maxChars)})`);
    }
    if (raw.evaluation === "turn")
      problems.push('fixed text cannot be evaluated every turn; give a function for "turn"');
  } else if (typeof own !== "function") {
    problems.push(kind === "prompt_section" ? "text must be text or a function" : "load must be a function");
  }

  if (problems.length > 0) throw new AgentSdkError("prompt", `Invalid ${label}: ${problems.join("; ")}.`);

  const stored: Stored = {
    kind,
    name: name as string,
    title: isText(raw.title) ? oneLine(raw.title) : (name as string),
    description: isText(raw.description)
      ? oneLine(raw.description)
      : kind === "prompt_section"
        ? "Prompt section from the SDK."
        : "Context source from the SDK.",
    ...(raw.after !== undefined ? { after: raw.after as string } : {}),
    evaluation: evaluation as PromptEvaluation,
    maxChars: maxChars as number,
    timeoutMs: timeoutMs as number,
    ...(text !== undefined ? { text } : { produce: own as Stored["produce"] }),
  };
  const shared = {
    name: stored.name,
    title: stored.title,
    description: stored.description,
    ...(stored.after !== undefined ? { after: stored.after } : {}),
    evaluation: stored.evaluation,
    maxChars: stored.maxChars,
    timeoutMs: stored.timeoutMs,
  };
  const handle: DefinedPromptSection | DefinedContextSource =
    kind === "prompt_section"
      ? Object.freeze({ kind, ...shared, ...(text !== undefined ? { text } : {}) })
      : Object.freeze({ kind, ...shared });
  definitions.set(handle, stored);
  return { stored, handle };
}

/**
 * Validate a prompt section and return its handle. Throws an `AgentSdkError`
 * with code `prompt` that lists every problem. The definition is copied, so
 * later changes to the object passed in have no effect.
 */
export function definePromptSection(definition: PromptSectionDefinition): DefinedPromptSection {
  return validate("prompt_section", definition, "text").handle as DefinedPromptSection;
}

/**
 * Validate a context source and return its handle. Throws an `AgentSdkError`
 * with code `prompt` that lists every problem.
 */
export function defineContextSource(definition: ContextSourceDefinition): DefinedContextSource {
  return validate("context_source", definition, "load").handle as DefinedContextSource;
}

function storedOf(list: unknown, option: string, kind: CodeSection["kind"], creator: string): Stored[] {
  if (list === undefined) return [];
  if (!Array.isArray(list)) throw new AgentSdkError("prompt", `AgentRuntimeOptions.${option} must be an array.`);
  return list.map((handle, index) => {
    const stored = handle !== null && typeof handle === "object" ? definitions.get(handle) : undefined;
    if (!stored || stored.kind !== kind) {
      throw new AgentSdkError("prompt", `AgentRuntimeOptions.${option}[${index}] was not created by ${creator}().`);
    }
    return stored;
  });
}

/**
 * @internal Register the prompt sections and context sources of
 * `createAgentRuntime({ promptSections, contextSources })` with the runtime
 * being created. Fails with code `prompt` for a value the define functions
 * did not return, a name given twice, an `after` that names no section, and
 * an `after` cycle; nothing is registered then.
 */
export function registerDefinedPromptSections(
  promptSections: readonly DefinedPromptSection[] | undefined,
  contextSources: readonly DefinedContextSource[] | undefined,
  logger: RuntimeLogger,
): void {
  const stored = [
    ...storedOf(promptSections, "promptSections", "prompt_section", "definePromptSection"),
    ...storedOf(contextSources, "contextSources", "context_source", "defineContextSource"),
  ];
  if (stored.length === 0) return;
  const warn = (message: string) => logger.warn(`[easy-agent] ⚠ ${message}`);
  try {
    registerCodeSections(
      stored.map((section) => ({ ...section, warn })),
      { reserved: RESERVED, builtIn: BUILT_IN_SECTIONS, top: TOP },
    );
  } catch (error) {
    throw new AgentSdkError("prompt", (error as Error).message, { cause: error });
  }
}

/** @internal Names a code section may not take, and the sections `after` may name. */
export const CODE_SECTION_ANCHORS = Object.freeze({ reserved: RESERVED, builtIn: BUILT_IN_SECTIONS, top: TOP });

/** @internal The kind and name of a prompt section or context source handle, or undefined for another value. */
export function definedSectionOf(
  handle: unknown,
): { kind: CodeSection["kind"]; name: string; after?: string } | undefined {
  const stored = handle !== null && typeof handle === "object" ? definitions.get(handle) : undefined;
  return stored
    ? { kind: stored.kind, name: stored.name, ...(stored.after !== undefined ? { after: stored.after } : {}) }
    : undefined;
}

/**
 * @internal The runtime section of a handle of `kind`, renamed and placed as
 * given (a plugin's sections are namespaced). Undefined for another value.
 */
export function buildDefinedSection(
  handle: unknown,
  kind: CodeSection["kind"],
  options: { name: string; after: string | undefined; warn: (message: string) => void; pluginId?: string },
): CodeSection | undefined {
  const stored = handle !== null && typeof handle === "object" ? definitions.get(handle) : undefined;
  if (!stored || stored.kind !== kind) return undefined;
  const { after: _after, ...rest } = stored;
  return {
    ...rest,
    name: options.name,
    ...(options.after !== undefined ? { after: options.after } : {}),
    warn: options.warn,
    ...(options.pluginId ? { pluginId: options.pluginId } : {}),
  };
}
