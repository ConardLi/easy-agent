import { EditFeedback } from "./editFeedback.js";
import type { Tool, ToolContext, ToolResult } from "./Tool.js";
import { resolveSafePath, updateWorkspaceFileData, WorkspacePathError } from "./pathUtils.js";
import { ConcurrentFileModificationError } from "../utils/atomicFile.js";
import { applyEditToContent, buildEditPreview, describeMatch, EditError } from "./editCore.js";
import { FileNotReadError, readBeforeEditActive, readBeforeEditEnabled, requireRead } from "./fileReads.js";
import { decodeText, encodeText, UndecodableTextError } from "./textFormat.js";

interface FileEditInput {
  file_path: string;
  old_string: string;
  new_string: string;
  /**
   * When true, replace EVERY occurrence of old_string (and report the count)
   * instead of requiring a unique match. Defaults to false, which keeps the
   * safe "must match exactly once" behavior.
   */
  replace_all?: boolean;
}

/** What the model is told about Edit; `readFirst` when an edit needs a Read of the file first. */
export function editDescription(readFirst: boolean): string {
  return [
    readFirst
      ? "Replace text in an existing file. Read the file first: an edit to a file you have not read in this session, or that changed after you read it, fails."
      : "Replace text in an existing file. Read the file first.",
    "Copy old_string from the file exactly, with its indentation and without Read's line-number prefix and tab. " +
      "Line breaks match in the file's own style (LF or CRLF), and the file keeps its line breaks, encoding, and byte-order mark.",
    "When there is no exact match, the edit tries in turn: curly and straight quotes as the same, spaces at line ends ignored, " +
      "and indentation that differs by the same amount on every line (new_string is then re-indented to match). " +
      "Such a match must be unique, and the result says which was used.",
    "old_string must match one place unless replace_all is true: include enough surrounding lines to make it unique. " +
      "When it matches no place, the error shows the closest lines with their numbers; when it matches several, it gives the line of each.",
    "For several changes to one file, MultiEdit (when you have it) applies them in one call.",
  ].join(" ");
}

export const fileEditTool: Tool = {
  name: "Edit",
  searchHint: "modify file contents in place",
  capabilities: {
    reads: "workspace",
    writes: "workspace",
    planModeAllowed: false,
    targets: { pathKeys: ["file_path"] },
  },
  render: { kind: "diff", summaryKey: "file_path" },
  get description() {
    return editDescription(readBeforeEditActive());
  },
  get compactHelp() {
    const guard = readBeforeEditActive() ? "Requires prior Read this session and unchanged file." : "Read first.";
    return {
      description: `Replace text. ${guard} Copy old_string exactly including indentation, excluding Read's line-number and tab prefix. Include context for a unique match unless replace_all. Unique fallbacks handle quotes, trailing spaces and uniform indentation shifts. Errors locate near or multiple matches. Each fallback reports which was used. Preserve encoding, BOM and line endings. Batch with MultiEdit if available.`,
      parameters: {
        file_path: null,
        old_string: null,
        new_string: "Match indentation",
        replace_all: "All occurrences (default false)",
      },
    };
  },
  inputSchema: {
    type: "object" as const,
    properties: {
      file_path: { type: "string", description: "File path to edit" },
      old_string: {
        type: "string",
        description:
          "Text to replace, exactly as it appears in the file; must match one place unless replace_all is true",
      },
      new_string: { type: "string", description: "Replacement text, with the indentation the file uses" },
      replace_all: {
        type: "boolean",
        description: "Replace all occurrences of old_string (default false). Use for renaming a symbol across a file.",
      },
    },
    required: ["file_path", "old_string", "new_string"],
  },
  async call(rawInput: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
    const input = rawInput as unknown as FileEditInput;
    if (!input.file_path || typeof input.old_string !== "string" || typeof input.new_string !== "string") {
      return { content: "Error: file_path, old_string, and new_string are required", isError: true };
    }

    const ledger = context.fileReads && (await readBeforeEditEnabled(context.cwd)) ? context.fileReads : undefined;
    try {
      const feedback = new EditFeedback(context);
      const result = await updateWorkspaceFileData(input.file_path, context.cwd, async (data, resolvedPath) => {
        if (ledger) requireRead(ledger, resolvedPath, input.file_path, data, "edit");
        const decoded = decodeText(data, { strict: true });
        const edit = applyEditToContent(decoded.text, {
          old_string: input.old_string,
          new_string: input.new_string,
          replace_all: input.replace_all === true,
        });
        const bytes = await feedback.prepare(resolvedPath, data, encodeText(edit.content, decoded.format));
        return {
          data: bytes,
          value: {
            bytes,
            resolvedPath,
            replacements: edit.replacements,
            matched: edit.matched,
            written: edit.written,
            kind: edit.kind,
          },
        };
      });
      context.fileReads?.record(result.value.resolvedPath, result.value.bytes);

      const countNote = result.value.replacements > 1 ? ` (${result.value.replacements} occurrences)` : "";
      const matchNote =
        result.value.kind === "exact"
          ? ""
          : `\nold_string did not match exactly; it was matched where ${describeMatch(result.value.kind)}. Check the preview.`;
      // The preview shows the text that was replaced and the text that was written.
      return {
        content: `Updated file: ${result.requestedPath}${countNote}${matchNote}\n${buildEditPreview(
          result.value.matched,
          result.value.written,
        )}${await feedback.finish()}`,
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
          content: `Error: ${error.message} in ${resolveSafePath(input.file_path, context.cwd)}`,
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
