import { writeProjectMemory } from "../context/memory/memdir.js";
import { isMemoryType } from "../context/memory/memoryTypes.js";
import type { Tool, ToolResult } from "./Tool.js";

export const memoryWriteTool: Tool = {
  name: "MemoryWrite",
  searchHint: "persist project memory notes across sessions",
  capabilities: { writes: "any", planModeAllowed: false },
  render: { kind: "generic", summaryKey: "name" },
  description:
    "Save authorized, durable project knowledge unavailable from the repository. Reusing a name and type replaces that topic. The tool writes frontmatter and maintains MEMORY.md.",
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string", description: "Short memory title." },
      description: { type: "string", description: "One-line hook used in MEMORY.md." },
      type: {
        type: "string",
        enum: ["user", "feedback", "project", "reference"],
        description: "Memory type.",
      },
      content: { type: "string", description: "Complete Markdown body without frontmatter." },
      file_name: {
        type: "string",
        description: "Optional .md file name without directories. Omit for automatic naming.",
      },
    },
    required: ["name", "description", "type", "content"],
    additionalProperties: false,
  },
  async call(input, context): Promise<ToolResult> {
    const name = typeof input.name === "string" ? input.name.trim() : "";
    const description = typeof input.description === "string" ? input.description.trim() : "";
    const type = input.type;
    const content = typeof input.content === "string" ? input.content.trim() : "";
    const fileName = typeof input.file_name === "string" ? input.file_name.trim() : undefined;

    if (!name || !description || !content || !isMemoryType(type)) {
      return {
        content: "Error: name, description, content, and a valid memory type are required.",
        isError: true,
      };
    }

    try {
      const result = await writeProjectMemory({
        cwd: context.cwd,
        name,
        description,
        type,
        content,
        ...(fileName ? { fileName } : {}),
      });
      const receipt = result.updatedExisting
        ? `Updated ${type} memory in ${result.fileName}.`
        : `Saved ${type} memory to ${result.fileName}.`;
      return {
        content:
          receipt +
          (result.indexed ? " Indexed in MEMORY.md." : " MEMORY.md reached its limit and omits this topic.") +
          " The topic header was checked in the managed memory store. These names are not workspace paths. Do not use Read or shell commands to verify this save.",
      };
    } catch (error) {
      return {
        content: `Error saving memory: ${error instanceof Error ? error.message : String(error)}`,
        isError: true,
      };
    }
  },
  isReadOnly() {
    return false;
  },
  isEnabled() {
    return true;
  },
};
