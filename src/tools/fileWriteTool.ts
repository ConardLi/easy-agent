import { EditFeedback } from "./editFeedback.js";
import { dirname } from "node:path";
import { getProjectMemoryDir } from "../context/memory/memdir.js";
import type { Tool, ToolContext, ToolResult } from "./Tool.js";
import { resolveSafePath, WorkspacePathError, writeWorkspaceFileFrom } from "./pathUtils.js";
import { ConcurrentFileModificationError } from "../utils/atomicFile.js";
import { FileNotReadError, readBeforeEditActive, readBeforeEditEnabled, requireRead } from "./fileReads.js";
import { decodeText, encodeText, withEol } from "./textFormat.js";

/**
 * The bytes to write over `existing`: `content` in the existing file's
 * encoding and byte-order mark, and with CRLF line breaks when the file
 * used them.
 */
function bytesFor(content: string, existing: Buffer | null): Buffer {
  if (!existing || existing.length === 0) return Buffer.from(content, "utf8");
  const { format } = decodeText(existing);
  const text = format.bom && content.startsWith("\uFEFF") ? content.slice(1) : content;
  return encodeText(format.eol === "\r\n" ? withEol(text, "\r\n") : text, format);
}

interface FileWriteInput {
  file_path: string;
  content: string;
}

export const fileWriteTool: Tool = {
  name: "Write",
  searchHint: "create or overwrite files",
  capabilities: { writes: "workspace", planModeAllowed: "plan_file_only", targets: { pathKeys: ["file_path"] } },
  render: { kind: "diff", summaryKey: "file_path" },
  get description() {
    return (
      "Create a file, or replace a file's whole content; missing parent directories are created. " +
      "To change part of an existing file, use Edit instead. " +
      (readBeforeEditActive()
        ? "Overwriting an existing file fails unless you have read it with the Read tool this session and it is unchanged. Shell output does not count. "
        : "Before you overwrite an existing file, Read it so that nothing you need is lost. ") +
      "An overwritten file keeps its encoding, byte-order mark, and CRLF line breaks."
    );
  },
  get compactHelp() {
    const guard = readBeforeEditActive()
      ? "Overwrites require a prior Read tool call this session and an unchanged file. Shell views do not count."
      : "Read before overwriting.";
    return {
      description: `Create or replace an entire file and create missing parents. ${guard} Preserve encoding, BOM and CRLF. Use Edit for partial changes.`,
      parameters: { file_path: null, content: null },
    };
  },
  inputSchema: {
    type: "object" as const,
    properties: {
      file_path: { type: "string", description: "File path to write" },
      content: { type: "string", description: "The complete new content of the file" },
    },
    required: ["file_path", "content"],
  },
  async call(rawInput: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
    const input = rawInput as unknown as FileWriteInput;
    if (!input.file_path) {
      return { content: "Error: file_path is required", isError: true };
    }
    if (typeof input.content !== "string") {
      return { content: "Error: content must be a string", isError: true };
    }

    const ledger = context.fileReads && (await readBeforeEditEnabled(context.cwd)) ? context.fileReads : undefined;
    try {
      const feedback = new EditFeedback(context);
      let wasEmpty = false;
      const result = await writeWorkspaceFileFrom(input.file_path, context.cwd, async (existing, resolvedPath) => {
        wasEmpty = existing?.length === 0;
        // Only a first encounter with an empty file can skip Read. A known file may have been truncated.
        if (ledger && existing && (!wasEmpty || ledger.readAt(resolvedPath) !== undefined)) {
          requireRead(ledger, resolvedPath, input.file_path, existing, "overwrite", context.cwd);
        }
        return feedback.prepare(resolvedPath, existing, bytesFor(input.content, existing));
      });
      context.fileReads?.record(result.resolvedPath, result.data);

      const prior = wasEmpty && result.data.length > 0 ? " (previously empty)" : "";
      return {
        content: `${result.existed ? "Updated" : "Created"} file: ${result.requestedPath} (${input.content.length} chars)${prior}${await feedback.finish()}`,
      };
    } catch (error: unknown) {
      if (error instanceof FileNotReadError || error instanceof ConcurrentFileModificationError) {
        return { content: `Error: ${error.message}`, isError: true };
      }
      if (error instanceof WorkspacePathError) {
        const memory =
          context.availableTools?.some((tool) => tool.name === "MemoryWrite") &&
          dirname(resolveSafePath(input.file_path, context.cwd)) === (await getProjectMemoryDir(context.cwd));
        const hint = memory ? " Use MemoryWrite for project memory. It maintains the memory index." : "";
        return { content: `Error: ${error.message}${hint}`, isError: true };
      }
      return {
        content: `Error writing file: ${error instanceof Error ? error.message : String(error)}`,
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
