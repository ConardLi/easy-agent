/**
 * Shared string-edit core for the Edit and MultiEdit tools.
 *
 * Edit handles `replace_all` itself and MultiEdit exposes batched edits.
 * Both paths share the same match/replace semantics, so we centralize them
 * here:
 *
 *   - smart-quote tolerant matching: `old_string` is located in the file
 *     as given first; when that finds nothing, curly and straight quotes are
 *     treated as equal so a straight-quote file still matches curly quotes
 *     from the model (and the other way round). `new_string` is always
 *     written exactly as given
 *   - literal replacement: `new_string` is spliced in by index, so `$&`,
 *     `$'`, `` $` ``, `$$` and `$1` are written as typed
 *   - unique-match safety: without `replace_all`, more than one match is an
 *     error rather than a silent first-only replace
 *   - `replace_all`: replace every occurrence and report the count
 */

/** A single find/replace operation, shared by Edit (one) and MultiEdit (many). */
export interface SingleEdit {
  old_string: string;
  new_string: string;
  replace_all?: boolean;
}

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

/** Replace the `length` characters at each offset with `replacement`, taken literally. */
function spliceAt(content: string, offsets: readonly number[], length: number, replacement: string): string {
  let result = "";
  let cursor = 0;
  for (const offset of offsets) {
    result += content.slice(cursor, offset) + replacement;
    cursor = offset + length;
  }
  return result + content.slice(cursor);
}

/**
 * Where `old_string` occurs in `content`. An exact match wins; only when there
 * is none are curly and straight quotes treated as the same character on both
 * sides. Quote normalization maps one UTF-16 unit to one, so offsets and
 * lengths in the normalized text are valid in the original.
 */
function locate(content: string, oldString: string): number[] {
  const exact = findOccurrences(content, oldString);
  if (exact.length > 0) return exact;
  const normalizedOld = normalizeQuotes(oldString);
  const normalizedContent = normalizeQuotes(content);
  if (normalizedOld === oldString && normalizedContent === content) return exact;
  return findOccurrences(normalizedContent, normalizedOld);
}

/**
 * Apply one edit to a string in memory. Pure function — callers handle file
 * IO and atomicity. Throws `EditError` with a model-facing message when the
 * edit can't be applied unambiguously.
 */
export function applyEditToContent(
  content: string,
  edit: SingleEdit,
): { content: string; replacements: number; matched: string } {
  const oldString = edit.old_string;
  const newString = edit.new_string;

  if (!oldString) {
    throw new EditError("old_string must not be empty");
  }
  if (oldString === newString) {
    throw new EditError("old_string and new_string are identical — nothing to change");
  }

  const offsets = locate(content, oldString);
  if (offsets.length === 0) {
    throw new EditError(`old_string not found`);
  }
  if (!edit.replace_all && offsets.length > 1) {
    throw new EditError(
      `old_string matched ${offsets.length} times; set replace_all=true or add surrounding context for a unique match`,
    );
  }

  const updated = spliceAt(content, offsets, oldString.length, newString);
  if (updated === content) {
    throw new EditError("old_string and new_string are identical in this file — nothing to change");
  }

  // The text actually replaced (it can differ from `old_string` in its quotes).
  const matched = content.slice(offsets[0], offsets[0] + oldString.length);
  return { content: updated, replacements: offsets.length, matched };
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
): { content: string; totalReplacements: number } {
  let current = content;
  let totalReplacements = 0;
  for (let i = 0; i < edits.length; i += 1) {
    try {
      const { content: next, replacements } = applyEditToContent(current, edits[i]);
      current = next;
      totalReplacements += replacements;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new EditError(`edit #${i + 1} failed: ${message}`);
    }
  }
  return { content: current, totalReplacements };
}

/** Build a small +/- preview of an edit for the tool result. */
export function buildEditPreview(oldString: string, newString: string): string {
  const oldLines = oldString.split("\n").slice(0, 3);
  const newLines = newString.split("\n").slice(0, 3);
  return ["Preview:", ...oldLines.map((line) => `- ${line}`), ...newLines.map((line) => `+ ${line}`)].join("\n");
}
