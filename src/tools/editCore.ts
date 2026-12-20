/**
 * Shared string-edit core for the Edit and MultiEdit tools.
 *
 * `old_string` is looked up in the file by a sequence of matches, each
 * tried only when the ones before it find nothing:
 *
 *   1. exact: the text as given, with its line breaks written the way the
 *      file writes them (so a CRLF file matches an `old_string` joined
 *      with LF)
 *   2. quotes: curly and straight quotes count as the same character
 *   3. trailing whitespace: whole lines that differ only in the spaces and
 *      tabs at their ends
 *   4. indentation: whole lines that differ only in their indentation,
 *      by the same amount on every line
 *
 * A match after the first two must be unique even with `replace_all`, and
 * the result says which one was used. `new_string` is written literally
 * (`$&` and the like are not replacement patterns), with the file's line
 * breaks and, after an indentation match, shifted by the same amount.
 *
 * Without `replace_all`, more than one match is an error that gives the line
 * of each; no match is an error that shows the lines most like `old_string`.
 */

import { dominantEol, withEol } from "./textFormat.js";

/** A single find/replace operation, shared by Edit (one) and MultiEdit (many). */
export interface SingleEdit {
  old_string: string;
  new_string: string;
  replace_all?: boolean;
}

/** How `old_string` was found. */
export type MatchKind = "exact" | "quotes" | "trailing-whitespace" | "indentation";

/** Thrown when an edit can't be applied; message is surfaced to the model. */
export class EditError extends Error {}

export function normalizeQuotes(value: string): string {
  return value.replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"');
}

export function countOccurrences(haystack: string, needle: string): number {
  return findOccurrences(haystack, needle).length;
}

/** Start offsets of every non-overlapping occurrence of `needle`, left to right. */
function findOccurrences(haystack: string, needle: string): number[] {
  if (!needle) return [];
  const found: number[] = [];
  let fromIndex = 0;
  while (true) {
    const foundIndex = haystack.indexOf(needle, fromIndex);
    if (foundIndex === -1) return found;
    found.push(foundIndex);
    fromIndex = foundIndex + needle.length;
  }
}

/** A stretch of the file to replace and the text to put there. */
interface Span {
  start: number;
  end: number;
  replacement: string;
}

interface Located {
  kind: MatchKind;
  spans: Span[];
}

/** Replace each span, taken literally. Spans are in order and do not overlap. */
function splice(content: string, spans: readonly Span[]): string {
  let result = "";
  let cursor = 0;
  for (const span of spans) {
    result += content.slice(cursor, span.start) + span.replacement;
    cursor = span.end;
  }
  return result + content.slice(cursor);
}

/** One line of the file: where it starts, where its text ends (before `\r\n` or `\n`), and its text. */
interface FileLine {
  start: number;
  end: number;
  text: string;
}

function fileLines(content: string): FileLine[] {
  const lines: FileLine[] = [];
  let start = 0;
  while (start <= content.length) {
    const newline = content.indexOf("\n", start);
    const lineEnd = newline === -1 ? content.length : newline;
    const end = lineEnd > start && content[lineEnd - 1] === "\r" ? lineEnd - 1 : lineEnd;
    lines.push({ start, end, text: content.slice(start, end) });
    if (newline === -1) break;
    start = newline + 1;
  }
  return lines;
}

/** 1-based line number of the character at `offset`. */
function lineNumberAt(content: string, offset: number): number {
  let line = 1;
  for (let index = content.indexOf("\n"); index !== -1 && index < offset; index = content.indexOf("\n", index + 1)) {
    line += 1;
  }
  return line;
}

function leadingWhitespace(text: string): string {
  return /^[ \t]*/.exec(text)?.[0] ?? "";
}

function isBlank(text: string): boolean {
  return text.trim() === "";
}

/**
 * Whole-line matches of `oldLines` in `lines`, line by line with `same`.
 * A trailing empty element of `oldLines` (from an `old_string` that ends
 * with a line break) is matched by the break after the last line.
 */
function lineWindows(
  lines: readonly FileLine[],
  oldLines: readonly string[],
  same: (fileLine: string, oldLine: string, index: number) => boolean,
): number[] {
  const starts: number[] = [];
  for (let first = 0; first + oldLines.length <= lines.length; first += 1) {
    let matches = true;
    for (let index = 0; index < oldLines.length && matches; index += 1) {
      matches = same(lines[first + index].text, oldLines[index], index);
    }
    if (matches) starts.push(first);
  }
  return starts;
}

/** `old_string` split into lines, without the empty last element a final line break leaves. */
function splitOld(oldLf: string): { lines: string[]; endsWithBreak: boolean } {
  const endsWithBreak = oldLf.endsWith("\n");
  const body = endsWithBreak ? oldLf.slice(0, -1) : oldLf;
  return { lines: body.split("\n"), endsWithBreak };
}

/** The span covering file lines `first` to `first + count - 1`, and the break after them when asked. */
function lineSpan(
  content: string,
  lines: readonly FileLine[],
  first: number,
  count: number,
  withBreak: boolean,
): { start: number; end: number } {
  const last = lines[first + count - 1];
  let end = last.end;
  if (withBreak) {
    if (content[end] === "\r") end += 1;
    if (content[end] === "\n") end += 1;
  }
  return { start: lines[first].start, end };
}

/** Matches whole lines that differ only in trailing spaces and tabs. */
function trailingWhitespaceMatches(lines: readonly FileLine[], oldLf: string): number[] {
  const { lines: oldLines } = splitOld(oldLf);
  return lineWindows(lines, oldLines, (fileLine, oldLine) => fileLine.trimEnd() === oldLine.trimEnd());
}

/**
 * Matches whole lines whose indentation differs from `old_string`'s by the
 * same number of characters on every non-blank line. A first line given
 * without indentation (copied from after the indentation) is left out of
 * the shift. Returns, for each match, its first line and the shift.
 */
function indentationMatches(lines: readonly FileLine[], oldLf: string): { first: number; shift: number }[] {
  const { lines: oldLines } = splitOld(oldLf);
  if (oldLines.every(isBlank)) return [];
  const found: { first: number; shift: number }[] = [];
  for (let first = 0; first + oldLines.length <= lines.length; first += 1) {
    let shift: number | undefined;
    let matches = true;
    for (let index = 0; index < oldLines.length && matches; index += 1) {
      const fileLine = lines[first + index].text.trimEnd();
      const oldLine = oldLines[index].trimEnd();
      if (isBlank(oldLine) || isBlank(fileLine)) {
        matches = isBlank(oldLine) && isBlank(fileLine);
        continue;
      }
      const fileIndent = leadingWhitespace(fileLine);
      const oldIndent = leadingWhitespace(oldLine);
      if (fileLine.slice(fileIndent.length) !== oldLine.slice(oldIndent.length)) {
        matches = false;
        continue;
      }
      // A first line given without its indentation does not set the shift.
      if (index === 0 && oldIndent.length === 0) continue;
      const lineShift = fileIndent.length - oldIndent.length;
      if (shift === undefined) shift = lineShift;
      else matches = shift === lineShift;
    }
    if (matches) found.push({ first, shift: shift ?? 0 });
  }
  return found;
}

/**
 * `text` indented by `shift` more characters (fewer when negative), using
 * `unit`. With `skipFirst`, the first line is left as it is: it follows
 * indentation the file keeps.
 */
function shiftIndentation(text: string, shift: number, unit: string, skipFirst: boolean): string {
  if (shift === 0) return text;
  return text
    .split("\n")
    .map((line, index) => {
      if (index === 0 && skipFirst) return line;
      if (isBlank(line)) return line;
      if (shift > 0) return unit.repeat(shift) + line;
      const indent = leadingWhitespace(line);
      return line.slice(Math.min(indent.length, -shift));
    })
    .join("\n");
}

/** The lines numbered from `firstLine`, in Read's `cat -n` style, for an error message. */
function numberedExcerpt(lines: readonly FileLine[], first: number, count: number): string {
  return lines
    .slice(first, first + count)
    .map((line, index) => `${first + index + 1}\t${line.text}`)
    .join("\n");
}

function lineList(numbers: readonly number[]): string {
  const shown = numbers.slice(0, 10).join(", ");
  return numbers.length > 10 ? `${shown}, and ${numbers.length - 10} more` : shown;
}

/** Character bigrams of `text` without surrounding whitespace, for a rough similarity. */
function bigrams(text: string): Map<string, number> {
  const trimmed = text.trim();
  const counts = new Map<string, number>();
  for (let index = 0; index + 1 < trimmed.length; index += 1) {
    const pair = trimmed.slice(index, index + 2);
    counts.set(pair, (counts.get(pair) ?? 0) + 1);
  }
  return counts;
}

/** Dice similarity of two lines' bigrams, from 0 to 1. */
function similarity(a: Map<string, number>, aText: string, b: Map<string, number>, bText: string): number {
  if (aText.trim() === bText.trim()) return 1;
  let total = 0;
  for (const count of a.values()) total += count;
  for (const count of b.values()) total += count;
  if (total === 0) return 0;
  let shared = 0;
  for (const [pair, count] of a) shared += Math.min(count, b.get(pair) ?? 0);
  return (2 * shared) / total;
}

const HINT_MAX_LINES = 12;
const HINT_MIN_SIMILARITY = 0.5;
/** Files with more lines than this are compared on `old_string`'s first lines only. */
const HINT_MAX_FILE_LINES = 20_000;

/**
 * The stretch of the file most like `old_string`, as a numbered excerpt, or
 * `undefined` when nothing is close.
 */
function closestLines(lines: readonly FileLine[], oldLf: string): string | undefined {
  const oldLines = splitOld(oldLf).lines;
  const compared = oldLines.slice(0, lines.length > HINT_MAX_FILE_LINES ? 2 : 8);
  const nonBlank = compared.map((line) => !isBlank(line));
  if (!nonBlank.some(Boolean)) return undefined;
  const oldGrams = compared.map(bigrams);
  const fileGrams = new Map<number, Map<string, number>>();
  const gramsAt = (index: number) => {
    let grams = fileGrams.get(index);
    if (!grams) {
      grams = bigrams(lines[index].text);
      fileGrams.set(index, grams);
    }
    return grams;
  };
  let best = { first: -1, score: 0 };
  for (let first = 0; first < lines.length; first += 1) {
    let sum = 0;
    let counted = 0;
    for (let index = 0; index < compared.length; index += 1) {
      if (!nonBlank[index]) continue;
      counted += 1;
      const fileIndex = first + index;
      if (fileIndex >= lines.length) continue;
      sum += similarity(oldGrams[index], compared[index], gramsAt(fileIndex), lines[fileIndex].text);
    }
    const score = counted > 0 ? sum / counted : 0;
    if (score > best.score) best = { first, score };
  }
  if (best.first < 0 || best.score < HINT_MIN_SIMILARITY) return undefined;
  const count = Math.min(Math.max(oldLines.length, 1), HINT_MAX_LINES, lines.length - best.first);
  return numberedExcerpt(lines, best.first, count);
}

/** The error for an `old_string` that is not in the file, with the closest lines when there are some. */
function notFound(content: string, oldLf: string): EditError {
  const excerpt = closestLines(fileLines(content), oldLf);
  if (!excerpt) {
    return new EditError(
      "old_string not found, and no lines in the file are close to it. Read the file again and copy the text to replace from it",
    );
  }
  return new EditError(
    "old_string not found. The closest lines in the file are below (line numbers and the tab after them are not part of the file); " +
      `copy old_string from them exactly, or Read the file again:\n${excerpt}\n`,
  );
}

/** The error for an `old_string` that matches several places without `replace_all`. */
function ambiguous(content: string, starts: readonly number[], kind: MatchKind): EditError {
  const lineNumbers = starts.map((offset) => lineNumberAt(content, offset));
  const how = kind === "exact" || kind === "quotes" ? "" : ` when ${describeMatch(kind)}`;
  const advice =
    kind === "exact" || kind === "quotes"
      ? "Include more surrounding lines to make it unique, or set replace_all to change every one"
      : "Include more surrounding lines, copied exactly, to make it unique";
  return new EditError(
    `old_string matches ${starts.length} places${how}, at lines ${lineList(lineNumbers)}. ${advice}`,
  );
}

/** How a non-exact match was made, for messages. */
export function describeMatch(kind: MatchKind): string {
  switch (kind) {
    case "quotes":
      return "curly and straight quotes count as the same";
    case "trailing-whitespace":
      return "spaces and tabs at line ends are ignored";
    case "indentation":
      return "indentation is ignored and new_string is re-indented to match";
    default:
      return "matched exactly";
  }
}

function locate(content: string, oldLf: string, newLf: string, replaceAll: boolean): Located {
  const eol = dominantEol(content);
  const oldText = withEol(oldLf, eol);
  const newText = withEol(newLf, eol);
  const literal = (starts: number[], length: number): Span[] =>
    starts.map((start) => ({ start, end: start + length, replacement: newText }));

  const exact = findOccurrences(content, oldText);
  if (exact.length > 0) {
    if (!replaceAll && exact.length > 1) throw ambiguous(content, exact, "exact");
    return { kind: "exact", spans: literal(exact, oldText.length) };
  }

  // Quote normalization maps one UTF-16 unit to one, so offsets carry over.
  const quoted = findOccurrences(normalizeQuotes(content), normalizeQuotes(oldText));
  if (quoted.length > 0) {
    if (!replaceAll && quoted.length > 1) throw ambiguous(content, quoted, "quotes");
    return { kind: "quotes", spans: literal(quoted, oldText.length) };
  }

  const lines = fileLines(content);
  const { lines: oldLines, endsWithBreak } = splitOld(oldLf);

  const trailing = trailingWhitespaceMatches(lines, oldLf);
  if (trailing.length > 1) {
    throw ambiguous(
      content,
      trailing.map((first) => lines[first].start),
      "trailing-whitespace",
    );
  }
  if (trailing.length === 1) {
    const span = lineSpan(content, lines, trailing[0], oldLines.length, endsWithBreak);
    return { kind: "trailing-whitespace", spans: [{ ...span, replacement: newText }] };
  }

  const indented = indentationMatches(lines, oldLf);
  if (indented.length > 1) {
    throw ambiguous(
      content,
      indented.map((match) => lines[match.first].start),
      "indentation",
    );
  }
  if (indented.length === 1) {
    const { first, shift } = indented[0];
    const span = lineSpan(content, lines, first, oldLines.length, endsWithBreak);
    // A first line given without indentation keeps the file's indentation.
    const firstIndent = leadingWhitespace(lines[first].text);
    const keepFirstIndent = leadingWhitespace(oldLines[0]).length === 0 && firstIndent.length > 0;
    const start = keepFirstIndent ? span.start + firstIndent.length : span.start;
    const unitSource = lines
      .slice(first, first + oldLines.length)
      .map((line) => leadingWhitespace(line.text))
      .find((indent) => indent.length > 0);
    const unit = unitSource?.startsWith("\t") ? "\t" : " ";
    const replacement = withEol(shiftIndentation(newLf, shift, unit, keepFirstIndent), eol);
    return { kind: "indentation", spans: [{ start, end: span.end, replacement }] };
  }

  throw notFound(content, oldLf);
}

/**
 * Apply one edit to a string in memory. Pure function — callers handle file
 * IO and atomicity. Throws `EditError` with a model-facing message when the
 * edit can't be applied unambiguously.
 */
export function applyEditToContent(
  content: string,
  edit: SingleEdit,
): { content: string; replacements: number; matched: string; written: string; kind: MatchKind } {
  const oldString = edit.old_string;
  const newString = edit.new_string;

  if (!oldString) {
    throw new EditError("old_string must not be empty");
  }
  if (oldString === newString) {
    throw new EditError("old_string and new_string are identical — nothing to change");
  }

  const located = locate(
    content,
    oldString.replace(/\r\n/g, "\n"),
    newString.replace(/\r\n/g, "\n"),
    edit.replace_all === true,
  );
  const updated = splice(content, located.spans);
  if (updated === content) {
    throw new EditError("old_string and new_string are identical in this file — nothing to change");
  }

  const first = located.spans[0];
  return {
    content: updated,
    replacements: located.spans.length,
    // The text actually replaced, and the text written in its place.
    matched: content.slice(first.start, first.end),
    written: first.replacement,
    kind: located.kind,
  };
}

/**
 * Apply a sequence of edits to a string, one after another. Each edit sees
 * the result of the previous one (chained editing). All-or-nothing: a failure
 * throws `EditError` tagged with the failing edit's index, and the caller
 * must NOT write partial results to disk.
 */
export function applyEditsToContent(
  content: string,
  edits: SingleEdit[],
): { content: string; totalReplacements: number; inexact: { index: number; kind: MatchKind }[] } {
  let current = content;
  let totalReplacements = 0;
  const inexact: { index: number; kind: MatchKind }[] = [];
  for (let i = 0; i < edits.length; i += 1) {
    try {
      const { content: next, replacements, kind } = applyEditToContent(current, edits[i]);
      current = next;
      totalReplacements += replacements;
      if (kind !== "exact") inexact.push({ index: i, kind });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new EditError(`edit #${i + 1} failed: ${message}`);
    }
  }
  return { content: current, totalReplacements, inexact };
}

/** Build a small +/- preview of an edit for the tool result. */
export function buildEditPreview(oldString: string, newString: string): string {
  const oldLines = oldString.replace(/\r\n/g, "\n").split("\n").slice(0, 3);
  const newLines = newString.replace(/\r\n/g, "\n").split("\n").slice(0, 3);
  return ["Preview:", ...oldLines.map((line) => `- ${line}`), ...newLines.map((line) => `+ ${line}`)].join("\n");
}
