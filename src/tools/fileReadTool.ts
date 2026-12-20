/**
 * FileReadTool — Read file contents with optional line range.
 */

import { activeHarness, harnessSetting } from "../harness/active.js";
import { toolConfigOf } from "../harness/selection.js";
import { getContextWindowForModel } from "../utils/tokens.js";
import { DEFAULT_MAX_RESULT_SIZE_CHARS, type Tool, type ToolContext, type ToolResult } from "./Tool.js";
import { readWorkspaceEntry, WorkspaceFileTooLargeError, WorkspacePathError } from "./pathUtils.js";
import { decodeText } from "./textFormat.js";
import { formatImageSizeError, imageBufferAsBlock, isImagePath, MAX_IMAGE_BYTES } from "./imageUtils.js";

interface FileReadInput {
  file_path: string;
  offset?: number;
  limit?: number;
}

/** Lines a call without `limit` gets, unless the Agent's `tools.config.Read.maxLines` sets another. */
export const DEFAULT_READ_MAX_LINES = 2000;
/** Characters of one line before the rest is cut, unless `tools.config.Read.maxLineChars` sets another. */
export const DEFAULT_READ_MAX_LINE_CHARS = 2000;

/**
 * Share of the main model's context window one Read result may fill when the
 * Agent's `tools.config.Read.maxResultChars` sets no size, at four characters
 * a token; never more than the general tool result limit.
 */
export const READ_CONTEXT_SHARE = 0.125;
const CHARS_PER_TOKEN = 4;

export interface ReadLimits {
  maxLines: number;
  maxLineChars: number;
  /** Characters of one result; the result ends at the last whole line that fits. */
  maxChars: number;
}

function contextShareChars(): number {
  const model = harnessSetting<string | undefined>("model.main");
  const window = getContextWindowForModel(model ?? "");
  return Math.floor(window * READ_CONTEXT_SHARE) * CHARS_PER_TOKEN;
}

/** Read's limits: built-in values sized to the main model's context window, or the Agent's `tools.config.Read`. */
export function readLimits(): ReadLimits {
  const config = toolConfigOf(activeHarness(), "Read");
  return {
    maxLines: config.maxLines ?? DEFAULT_READ_MAX_LINES,
    maxLineChars: config.maxLineChars ?? DEFAULT_READ_MAX_LINE_CHARS,
    maxChars: config.maxResultChars ?? Math.min(DEFAULT_MAX_RESULT_SIZE_CHARS, contextShareChars()),
  };
}

function readDescription(limits: ReadLimits): string {
  return (
    "Read a file in the workspace. Each line comes back prefixed with its line number and a tab (cat -n style); " +
    "the prefix is not part of the file, so leave it out of Edit's old_string. " +
    `Without limit, up to ${limits.maxLines} lines (and about ${limits.maxChars} characters) are returned from offset; ` +
    "the result of a longer file says how many lines it has, " +
    "so read on with offset, or find the lines you need with Grep and read that range with offset and limit. " +
    `A line longer than ${limits.maxLineChars} characters is cut, and the result says so. ` +
    "Read several files in one response when you need them all. A directory path returns its entries, and an image file returns the image."
  );
}

/** Characters kept free in a result's size for its header line and notes. */
const RESULT_FRAME_CHARS = 400;

/** A line longer than `maxChars`, cut with a marker of how much is left out. */
function cutLongLine(line: string, maxChars: number): string {
  return line.length <= maxChars ? line : `${line.slice(0, maxChars)} [… ${line.length - maxChars} more characters]`;
}

/** How many of `lines`, numbered from `startLine`, fit in `maxChars` characters of numbered output; at least one. */
function linesWithin(lines: readonly string[], startLine: number, maxChars: number): number {
  const padWidth = String(startLine + lines.length - 1).length;
  let used = 0;
  for (let index = 0; index < lines.length; index++) {
    used += padWidth + 1 + lines[index]!.length + 1;
    if (used > maxChars) return Math.max(1, index);
  }
  return lines.length;
}

function addLineNumbers(content: string, startLine: number): string {
  const lines = content.split("\n");
  const maxLineNum = startLine + lines.length - 1;
  const padWidth = String(maxLineNum).length;

  return lines.map((line, index) => `${String(startLine + index).padStart(padWidth, " ")}\t${line}`).join("\n");
}

export const fileReadTool: Tool = {
  name: "Read",
  searchHint: "read files, images, PDFs, notebooks",
  capabilities: { reads: "workspace", planModeAllowed: true, targets: { pathKeys: ["file_path"] } },
  render: { kind: "read", summaryKey: "file_path" },
  get description() {
    return readDescription(readLimits());
  },
  inputSchema: {
    type: "object" as const,
    properties: {
      file_path: {
        type: "string",
        description: "The absolute or relative path to the file to read",
      },
      offset: {
        type: "number",
        description: "The 1-indexed line number to start reading from (default: 1)",
      },
      limit: {
        type: "number",
        description: "The number of lines to read (default: the line limit stated above)",
      },
    },
    required: ["file_path"],
  },
  async call(rawInput: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
    const input = rawInput as unknown as FileReadInput;
    if (!input.file_path) {
      return { content: "Error: file_path is required", isError: true };
    }

    const offset = input.offset ?? 1;
    const limit = input.limit;
    const imagePath = isImagePath(input.file_path);

    try {
      const entry = await readWorkspaceEntry(input.file_path, context.cwd, {
        ...(imagePath ? { maxFileBytes: MAX_IMAGE_BYTES } : {}),
      });
      if (entry.kind === "directory") {
        return { content: `Directory listing for ${input.file_path}:\n${entry.entries.join("\n")}` };
      }

      if (isImagePath(entry.requestedPath)) {
        const img = imageBufferAsBlock(entry.requestedPath, entry.data);
        if (!img.ok) {
          return { content: `Error: ${img.error}`, isError: true };
        }
        return {
          content: [
            { type: "text", text: `Read image ${input.file_path} (${img.mediaType}, ${img.bytes} bytes)` },
            img.block,
          ],
        };
      }

      context.fileReads?.record(entry.resolvedPath, entry.data, entry.stats.mtimeMs);
      const limits = readLimits();
      // Lines are shown without their line break, CRLF or LF, and without a byte-order mark.
      const allLines = decodeText(entry.data)
        .text.split("\n")
        .map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
      const startIdx = Math.max(0, offset - 1);
      const lineLimit = limit ? limit : limits.maxLines;
      const rawLines = allLines.slice(startIdx, Math.min(allLines.length, startIdx + lineLimit));
      const candidateLines = rawLines.map((line) => cutLongLine(line, limits.maxLineChars));
      const fitting = linesWithin(candidateLines, startIdx + 1, limits.maxChars - RESULT_FRAME_CHARS);
      const selectedLines = candidateLines.slice(0, fitting);
      const cut = rawLines.slice(0, fitting).filter((line) => line.length > limits.maxLineChars).length;
      const endIdx = startIdx + selectedLines.length;
      const sizeCut = fitting < candidateLines.length;
      const numbered = addLineNumbers(selectedLines.join("\n"), startIdx + 1);
      const numLines = selectedLines.length;
      const rangeInfo =
        startIdx > 0 || endIdx < allLines.length
          ? ` (lines ${startIdx + 1}-${startIdx + numLines} of ${allLines.length})`
          : ` (${allLines.length} lines)`;
      const notes: string[] = [];
      if ((!limit || sizeCut) && endIdx < allLines.length) {
        notes.push(
          `[The file has ${allLines.length} lines; lines ${startIdx + 1}-${endIdx} are shown. ` +
            `Read on with offset ${endIdx + 1}, or find the lines you need with Grep and read that range.]`,
        );
      }
      if (cut > 0) {
        notes.push(
          `[${cut === 1 ? "1 line was" : `${cut} lines were`} longer than ${limits.maxLineChars} characters and cut. ` +
            "Use Grep or a shell command to see the rest of a long line.]",
        );
      }
      const tail = notes.length > 0 ? `\n\n${notes.join("\n")}` : "";

      return { content: `${entry.requestedPath}${rangeInfo}\n${numbered}${tail}` };
    } catch (error: unknown) {
      if (error instanceof WorkspacePathError) {
        return { content: `Error: ${error.message}`, isError: true };
      }
      if (error instanceof WorkspaceFileTooLargeError && imagePath) {
        return { content: `Error: ${formatImageSizeError(error.actualBytes)}`, isError: true };
      }
      const err = error as NodeJS.ErrnoException;
      if (err.code === "ENOENT") {
        return { content: `Error: File not found: ${input.file_path}`, isError: true };
      }
      if (err.code === "EACCES") {
        return { content: `Error: Permission denied: ${input.file_path}`, isError: true };
      }
      return { content: `Error reading file: ${err.message}`, isError: true };
    }
  },
  isReadOnly(): boolean {
    return true;
  },
  isEnabled(): boolean {
    return true;
  },
  isConcurrencySafe(): boolean {
    // Pure stat + read; no shared state. Safe to run N reads in parallel.
    return true;
  },
};
