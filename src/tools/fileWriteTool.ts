import type { Tool, ToolContext, ToolResult } from "./Tool.js";
import { WorkspacePathError, writeWorkspaceFile } from "./pathUtils.js";

interface FileWriteInput {
  file_path: string;
  content: string;
}

export const fileWriteTool: Tool = {
  name: "Write",
  searchHint: "create or overwrite files",
  capabilities: { writes: "workspace", planModeAllowed: "plan_file_only", targets: { pathKeys: ["file_path"] } },
  render: { kind: "diff", summaryKey: "file_path" },
  description:
    "Create a file, or replace a file's whole content; missing parent directories are created. " +
    "To change part of an existing file, use Edit instead. Before you overwrite an existing file, Read it so that nothing you need is lost.",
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

    try {
      const result = await writeWorkspaceFile(input.file_path, context.cwd, input.content);

      return {
        content: `${result.existed ? "Updated" : "Created"} file: ${result.requestedPath} (${input.content.length} chars)`,
      };
    } catch (error: unknown) {
      if (error instanceof WorkspacePathError) {
        return { content: `Error: ${error.message}`, isError: true };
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
