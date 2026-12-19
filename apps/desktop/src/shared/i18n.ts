/**
 * The interface language, shared by the main process and the renderer.
 *
 * The Chinese source text is the message id: `t("新建会话")` returns it as
 * written while the locale is `zh-CN`, and its entry in `locales/en.ts` while
 * it is `en`. Placeholders look like `{name}`; `${NAME}` is left as written,
 * because settings text shows environment variable references that way.
 * Where the same Chinese needs different English (关闭 is both "Close" and
 * "Off"), `tc` adds a context: its entry is keyed `关闭#off`.
 * `npm run check:i18n` keeps the calls and the English catalog in step.
 */

import { en } from "./locales/en";

export const LOCALES = ["zh-CN", "en"] as const;
export type Locale = (typeof LOCALES)[number];

/** The language preference: a locale, or whichever the system prefers. */
export const LANGUAGES = ["system", ...LOCALES] as const;
export type Language = (typeof LANGUAGES)[number];

/** Each language's name in that language, as the language setting lists it. */
export const LANGUAGE_NAMES: Record<Locale, string> = { "zh-CN": "中文", en: "English" };

export type Vars = Record<string, string | number>;
/** An English entry: text with `{placeholders}`, or a function of the values, e.g. for plurals. */
export type Message = string | ((vars: Vars) => string);
export type Catalog = Record<string, Message>;

let current: Locale = "zh-CN";

export const getLocale = (): Locale => current;

export function setLocale(locale: Locale): void {
  current = locale;
}

/** The first of the system's preferred languages the app has: Chinese for any `zh*`, English otherwise. */
export function localeFromSystem(languages: readonly string[]): Locale {
  for (const language of languages) {
    if (/^zh(?:[-_]|$)/i.test(language)) return "zh-CN";
    if (/^en(?:[-_]|$)/i.test(language)) return "en";
  }
  return "en";
}

export const resolveLocale = (language: Language, system: Locale): Locale => (language === "system" ? system : language);

/** `{name}`, but not `${NAME}`. The check script matches placeholders the same way. */
const PLACEHOLDER = /(?<!\$)\{([A-Za-z_]\w*)\}/g;

function message(source: string, context?: string): Message {
  return (current === "en" ? en[context ? `${source}#${context}` : source] : undefined) ?? source;
}

function fill(text: string, vars: Vars): string {
  return text.replace(PLACEHOLDER, (match, name: string) => (name in vars ? String(vars[name]) : match));
}

function translate(entry: Message, vars: Vars | undefined): string {
  if (typeof entry === "function") return entry(vars ?? {});
  return vars ? fill(entry, vars) : entry;
}

/** The text for `source` in the current locale; untranslated text falls back to the source. */
export function t(source: string, vars?: Vars): string {
  return translate(message(source), vars);
}

/**
 * Text kept in state and worded each time it is shown, so it follows a later
 * change of language. Its values may be such text too.
 */
export interface LaterText {
  source: string;
  vars?: Record<string, string | number | LaterText>;
}

/** Text from outside the app, shown as written, or the app's own text worded when shown. */
export type Wording = string | LaterText;

/** `t`, worded later: for text a view keeps, such as a notice in a conversation. Show it with `shown`. */
export function tLater(source: string, vars?: LaterText["vars"]): LaterText {
  return vars ? { source, vars } : { source };
}

/** `text` in the current locale. */
export function shown(text: Wording): string {
  if (typeof text === "string") return text;
  if (!text.vars) return t(text.source);
  const vars: Vars = {};
  for (const [name, value] of Object.entries(text.vars)) vars[name] = typeof value === "object" ? shown(value) : value;
  return t(text.source, vars);
}

/** `t` for Chinese text whose English depends on where it is used; `context` is a short English word such as "off". */
export function tc(source: string, context: string, vars?: Vars): string {
  return translate(message(source, context), vars);
}

/**
 * `t` for text with other things in it, such as React elements: the
 * translated text split at its placeholders, each replaced by its value.
 * Strings and numbers among the values are filled in as `t` would; an
 * English function entry gets `{name}` for any other value, so its plural
 * form cannot depend on that value.
 */
export function tParts<V>(source: string, values: Record<string, V>): (string | V)[] {
  const vars: Vars = {};
  for (const [name, value] of Object.entries(values)) vars[name] = typeof value === "string" || typeof value === "number" ? value : `{${name}}`;
  const entry = message(source);
  const text = typeof entry === "function" ? entry(vars) : fill(entry, vars);
  const parts: (string | V)[] = [];
  let last = 0;
  for (const match of text.matchAll(PLACEHOLDER)) {
    const name = match[1]!;
    if (!(name in values)) continue;
    parts.push(text.slice(last, match.index), values[name]!);
    last = match.index + match[0].length;
  }
  parts.push(text.slice(last));
  return parts.filter((part) => part !== "");
}
