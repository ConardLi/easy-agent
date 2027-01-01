import { EditFeedback } from "./editFeedback.js";
import type { Tool, ToolContext, ToolResult } from "./Tool.js";
import { resolveSafePath, updateWorkspaceFileData, WorkspacePathError } from "./pathUtils.js";
import { ConcurrentFileModificationError } from "../utils/atomicFile.js";
import { applyEditsToContent, describeMatch, EditError, type SingleEdit } from "./editCore.js";
import { FileNotReadError, readBeforeEditActive, readBeforeEditEnabled, requireRead } from "./fileReads.js";
import { decodeText, encodeText, UndecodableTextError } from "./textFormat.js";

/**
 * MultiEdit — apply several find/replace edits to a single file in one call.
 *
 * The point of the tool is to cut tool round-trips and to make a batch of edits ATOMIC:
 *
 *   - edits apply in order; each one operates on the result of the previous
 *     (so you can create a string in edit #1 and modify it in edit #2)
 *   - if ANY edit fails to match, nothing is written and the error names the
 *     failing edit's index — the file is left untouched
 *
 * File-history snapshotting (for /rewind) is handled by the agentic loop,
 * which backs up the target file before Write/Edit/MultiEdit runs.
 */
interface MultiEditInput {
  file_path: string;
  edits: SingleEdit[];
}

function validateEdits(value: unknown): value is SingleEdit[] {
  if (!Array.isArray(value) || value.length === 0) return false;
  return value.every(
    (e) =>
      e &&
      typeof e === "object" &&
      typeof (e as SingleEdit).old_string === "string" &&
      typeof (e as SingleEdit).new_string === "string",
  );
}

export const multiEditTool: Tool = {
  name: "MultiEdit",
  searchHint: "apply several edits to one file atomically",
  capabilities: {
    reads: "workspace",
    writes: "workspace",
    planModeAllowed: false,
    targets: { pathKeys: ["file_path"] },
  },
  render: { kind: "diff", summaryKey: "file_path" },
  get description() {
    return (
      "Apply several replacements to one file in a single call. Edits apply in order, each to the result of the previous one, " +
      "and follow Edit's matching rules (exact text first, one match unless replace_all is true). " +
      (readBeforeEditActive()
        ? "As with Edit, the file must have been read in this session and be unchanged since. "
        : "") +
      "If any edit fails to match, nothing is written and the error names the edit and shows where the file differs."
    );
  },
  get compactHelp() {
    const guard = readBeforeEditActive()
      ? "Requires a prior Read tool call this session and unchanged file. Shell views do not count. "
      : "";
    return {
      description: `Apply ordered edits to one file atomically. ${guard}Each matches the previous result exactly first, uniquely unless replace_all. A mismatch shows the failed edit and differences, and writes nothing.`,
      parameters: { file_path: null, edits: null },
    };
  },
  inputSchema: {
    type: "object" as const,
    properties: {
      file_path: { type: "string", description: "File path to edit" },
      edits: {
        type: "array",
        description: "Ordered list of edits to apply to the file.",
        items: {
          type: "object",
          properties: {
            old_string: { type: "string", description: "Existing text to replace" },
            new_string: { type: "string", description: "Replacement text" },
            replace_all: {
              type: "boolean",
              description: "Replace all occurrences of old_string in this edit (default false).",
            },
          },
          required: ["old_string", "new_string"],
        },
      },
    },
    required: ["file_path", "edits"],
  },
  async call(rawInput: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
    const input = rawInput as unknown as MultiEditInput;
    if (!input.file_path) {
      return { content: "Error: file_path is required", isError: true };
    }
    if (!validateEdits(input.edits)) {
      return {
        content: "Error: edits must be a non-empty array of { old_string, new_string } objects",
        isError: true,
      };
    }

    const ledger = context.fileReads && (await readBeforeEditEnabled(context.cwd)) ? context.fileReads : undefined;
    try {
      const feedback = new EditFeedback(context);
      const result = await updateWorkspaceFileData(input.file_path, context.cwd, async (data, resolvedPath) => {
        if (ledger) requireRead(ledger, resolvedPath, input.file_path, data, "edit", context.cwd);
        const decoded = decodeText(data, { strict: true });
        const edit = applyEditsToContent(decoded.text, input.edits);
        const bytes = await feedback.prepare(resolvedPath, data, encodeText(edit.content, decoded.format));
        return {
          data: bytes,
          value: { bytes, resolvedPath, replacements: edit.totalReplacements, inexact: edit.inexact },
        };
      });
      context.fileReads?.record(result.value.resolvedPath, result.value.bytes);

      const notes = result.value.inexact.map(
        ({ index, kind }) =>
          `\nedit #${index + 1}: old_string did not match exactly; it was matched where ${describeMatch(kind)}.`,
      );
      return {
        content: `Updated file: ${result.requestedPath} — applied ${input.edits.length} edit(s), ${result.value.replacements} replacement(s)${notes.join("")}${await feedback.finish()}`,
      };
    } catch (error: unknown) {
      if (error instanceof FileNotReadError) {
        return { content: `Error: ${error.message}`, isError: true };
      }
      if (error instanceof UndecodableTextError) {
        return {
          content: `Error: ${error.message}. Use Write to replace the whole file, or a shell command, instead.`,
          isError: true,
        };
      }
      if (error instanceof EditError) {
        return {
          content: `Error: ${error.message} (no changes written to ${resolveSafePath(input.file_path, context.cwd)})`,
          isError: true,
        };
      }
      if (error instanceof WorkspacePathError) {
        return { content: `Error: ${error.message}`, isError: true };
      }
      if (error instanceof ConcurrentFileModificationError) {
        return { content: `Error: ${error.message}`, isError: true };
      }
      return {
        content: `Error editing file: ${error instanceof Error ? error.message : String(error)}`,
        isError: true,
      };
    }
  },
  isReadOnly(): boolean {
    return false;
  },
  isEnabled(): boolean {
    return true;
  },
};
