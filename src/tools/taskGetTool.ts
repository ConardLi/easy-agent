/**
 * TaskGet — fetch a single task's full record.
 *
 * Matters because TaskList only returns a
 * trimmed summary (id/subject/status/blockedBy), so the model uses
 * TaskGet to see the description + full context before editing.
 */

import { getTask } from "../state/taskStore.js";
import { isTaskGraphEnabled, resolveTaskScope, validateTaskActor } from "./taskScope.js";
import type { Tool, ToolContext, ToolResult } from "./Tool.js";

const TOOL_NAME = "TaskGet";

export const taskGetTool: Tool = {
  name: TOOL_NAME,
  searchHint: "retrieve a task by ID",
  shouldDefer: true,
  capabilities: { coordination: true, planModeAllowed: true },
  render: { kind: "generic", summaryKey: "taskId" },

  description:
    "Retrieve the full details of a single task by id. Always call this before TaskUpdate to read current state.",

  compactHelp: {
    description:
      "Read a task by ID when details are missing or shared state may have changed. No lookup needed for your own status update.",
  },

  inputSchema: {
    type: "object" as const,
    properties: {
      taskId: { type: "string", minLength: 1, description: "The id of the task to retrieve." },
    },
    required: ["taskId"],
    additionalProperties: false,
  },

  async call(input: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
    const actorError = await validateTaskActor(context);
    if (actorError) return { content: `Error: ${actorError}`, isError: true };
    const taskId = typeof input.taskId === "string" ? input.taskId.trim() : "";
    if (!taskId) return { content: "Error: `taskId` is required.", isError: true };

    const taskListId = resolveTaskScope(context).listId;
    const task = await getTask(taskListId, taskId);
    if (!task) return { content: "Task not found" };

    const lines = [`Task #${task.id}: ${task.subject}`, `Status: ${task.status}`, `Description: ${task.description}`];
    if (task.activeForm) lines.push(`ActiveForm: ${task.activeForm}`);
    if (task.owner) lines.push(`Owner: ${task.owner}`);
    if (task.blockedBy.length > 0) {
      lines.push(`Blocked by: ${task.blockedBy.map((id) => `#${id}`).join(", ")}`);
    }
    if (task.blocks.length > 0) {
      lines.push(`Blocks: ${task.blocks.map((id) => `#${id}`).join(", ")}`);
    }

    return { content: lines.join("\n") };
  },

  isReadOnly() {
    return true;
  },

  isEnabled() {
    return isTaskGraphEnabled();
  },
};
