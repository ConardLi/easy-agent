/**
 * FileReadTool — Read file contents with optional line range.
 */

import { readdir } from "node:fs/promises";
import { activeHarness, harnessFor, harnessSetting } from "../harness/active.js";
import { toolConfigOf } from "../harness/selection.js";
import { getContextWindowForModel } from "../utils/tokens.js";
import { DEFAULT_MAX_RESULT_SIZE_CHARS, type Tool, type ToolContext, type ToolResult } from "./Tool.js";
import {
  resolveSafePath,
  withValidatedWorkspacePath,
  WorkspaceFileTooLargeError,
  WorkspacePathError,
} from "./pathUtils.js";
import { readPage } from "./readPage.js";
import { previewImage } from "./imagePreview.js";
import { formatImageSizeError, isImagePath, MAX_IMAGE_BYTES } from "./imageUtils.js";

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
export function readLimits(config = toolConfigOf(activeHarness(), "Read")): ReadLimits {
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
    "Read several files in one response when you need them all. Directories return entries. Images and Jupyter notebook source cells are supported."
  );
}

export const fileReadTool: Tool = {
  name: "Read",
  searchHint: "read files, images, Jupyter notebook cells",
  capabilities: { reads: "workspace", planModeAllowed: true, targets: { pathKeys: ["file_path"] } },
  render: { kind: "read", summaryKey: "file_path" },
  get description() {
    return readDescription(readLimits());
  },
  get compactHelp() {
    const { maxLines, maxChars, maxLineChars } = readLimits();
    return {
      description: `Read workspace files, directories, images or notebook cells. Omit the line-number and tab prefix when editing. Default ${maxLines} lines, ~${maxChars} chars, lines cut at ${maxLineChars} chars. Continue by offset or Grep then read a range. Batch independent reads.`,
      parameters: { file_path: "Absolute or relative path", offset: "First line (default 1)", limit: "Line count" },
    };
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
      const config = toolConfigOf(await harnessFor(context.cwd), "Read");
      const limits = readLimits(config);
      const start = Math.max(1, Math.floor(offset));
      const count = limit && limit > 0 ? Math.max(1, Math.floor(limit)) : limits.maxLines;
      const requested = resolveSafePath(input.file_path, context.cwd);
      const entry = await withValidatedWorkspacePath(
        input.file_path,
        context.cwd,
        async (resolvedPath, stats, handle) => {
          if (stats.isDirectory()) {
            const entries = await readdir(resolvedPath);
            return { result: { content: `Directory listing for ${input.file_path}:\n${entries.join("\n")}` } };
          }
          if (!handle) throw new WorkspacePathError(`Cannot open file: ${input.file_path}`);
          const notebook = requested.toLowerCase().endsWith(".ipynb") && config.readNotebooks !== false;
          const maxBytes = imagePath
            ? Math.min(
                config.maxImageBytes ?? 32 * 1024 * 1024,
                config.resizeImages === false ? MAX_IMAGE_BYTES : Infinity,
              )
            : notebook
              ? (config.maxNotebookBytes ?? 16 * 1024 * 1024)
              : undefined;
          if (maxBytes !== undefined && stats.size > maxBytes)
            throw new WorkspaceFileTooLargeError(stats.size, maxBytes);
          if (imagePath) {
            return { result: previewImage(input.file_path, await handle.readFile({ signal: context.abortSignal })) };
          }
          const page = await readPage(handle, {
            start,
            count,
            limits,
            notebook,
            rejectBinary: config.rejectBinary !== false,
            digest: !!context.fileReads,
            signal: context.abortSignal,
          });
          return { page, resolvedPath, mtimeMs: stats.mtimeMs };
        },
      );
      if (entry.result) return entry.result;
      const { numbered, end, total, cut, digest } = entry.page;
      // The digest covers the entire stream even when the requested page was
      // empty. Only a returned page can establish or refresh edit evidence.
      if (start > total)
        return { content: `${input.file_path} (${total} lines)\nOffset ${start} exceeds the file length.` };
      if (digest && end >= start) context.fileReads?.recordDigest(entry.resolvedPath, digest, entry.mtimeMs);
      const rangeInfo = start > 1 || end < total ? ` (lines ${start}-${end} of ${total})` : ` (${total} lines)`;
      const notes: string[] = [];
      if ((!limit || end - start + 1 < count) && end < total) {
        notes.push(
          `[The file has ${total} lines; lines ${start}-${end} are shown. ` +
            `Read on with offset ${end + 1}, or find the lines you need with Grep and read that range.]`,
        );
      }
      if (cut > 0) {
        notes.push(
          `[${cut === 1 ? "1 line was" : `${cut} lines were`} longer than ${limits.maxLineChars} characters and cut. ` +
            "Use Grep or a shell command to see the rest of a long line.]",
        );
      }
      const tail = notes.length > 0 ? `\n\n${notes.join("\n")}` : "";
      return { content: `${input.file_path}${rangeInfo}\n${numbered}${tail}` };
    } catch (error: unknown) {
      if (error instanceof WorkspacePathError) {
        return { content: `Error: ${error.message}`, isError: true };
      }
      if (error instanceof WorkspaceFileTooLargeError && imagePath) {
        return { content: `Error: ${formatImageSizeError(error.actualBytes, error.maxBytes)}`, isError: true };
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
