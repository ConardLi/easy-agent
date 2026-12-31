/**
 * TaskUpdate — modify a task in the persistent task graph.
 *
 * Updates session tasks or the active team's shared task list.
 *
 * Supports:
 *   - field edits: subject / description / activeForm
 *   - status changes (incl. "deleted" pseudo-status → calls deleteTask)
 *   - metadata merge (setting a key to null deletes it)
 *   - dependency edits via `addBlockedBy` / `addBlocks`
 *
 * The reason we accept `"deleted"` on `status` (rather than a separate
 * TaskDelete tool) is that the model already has `status` in its
 * working memory; collapsing the two saves a tool slot and makes the
 * "finished with it, throw it away" flow one call instead of two.
 */

import { blockTask, deleteTask, getTask, updateTask, updateTeamTask } from "../state/taskStore.js";
import { isTaskGraphEnabled, resolveTaskScope, validateTaskActor, withActiveTaskActor } from "./taskScope.js";
import type { Task, TaskStatus } from "../types/task.js";
import { TASK_STATUSES } from "../types/task.js";
import type { Tool, ToolContext, ToolResult } from "./Tool.js";

const TOOL_NAME = "TaskUpdate";

type UpdateStatus = TaskStatus | "deleted";
const UPDATE_STATUSES: ReadonlySet<string> = new Set<string>([...TASK_STATUSES, "deleted"]);

function pickString(input: Record<string, unknown>, key: string): string | undefined {
  const value = input[key];
  return typeof value === "string" ? value : undefined;
}

function pickStringArray(input: Record<string, unknown>, key: string): string[] | undefined {
  const value = input[key];
  if (!Array.isArray(value)) return undefined;
  const strings = value.filter((x): x is string => typeof x === "string");
  return strings.length === value.length ? strings : undefined;
}

function mergeMetadata(
  existing: Record<string, unknown> | undefined,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...(existing ?? {}) };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      delete merged[key];
    } else {
      merged[key] = value;
    }
  }
  return merged;
}

export const taskUpdateTool: Tool = {
  name: TOOL_NAME,
  searchHint: "update a task",
  capabilities: { coordination: true, planModeAllowed: true },
  render: { kind: "generic", summaryKey: "taskId" },

  description:
    "Update a task in the persistent task graph. Use this to mark progress " +
    "(pending → in_progress → completed), edit fields, add dependencies, or delete " +
    "tasks by setting status to 'deleted'. Set a task in_progress when you start it and completed as soon as it is done. " +
    "Before you change the description or dependencies of a task others may have changed, read its latest state with TaskGet.",

  compactHelp: {
    description:
      "Set in_progress on start and completed when done. Use known IDs directly for your own status. Read shared state before editing fields or dependencies others may have changed.",
    parameters: {
      taskId: null,
      description: null,
      subject: "Imperative title",
      activeForm: "Present continuous for spinner",
      status: "deleted also cleans references",
      addBlocks: "Downstream task IDs",
      addBlockedBy: "Upstream task IDs",
      metadata: "Merge keys, null deletes",
    },
  },
  inputSchema: {
    type: "object" as const,
    properties: {
      taskId: { type: "string", minLength: 1, description: "The id of the task to update." },
      subject: { type: "string", description: "New subject (imperative form)." },
      description: { type: "string", description: "New description." },
      activeForm: {
        type: "string",
        description: "Present-continuous form shown in the spinner while the task is in_progress.",
      },
      status: {
        type: "string",
        enum: ["pending", "in_progress", "completed", "deleted"],
        description: "New status. 'deleted' removes the task and cleans up references.",
      },
      addBlocks: {
        type: "array",
        items: { type: "string" },
        description: "Task ids that this task blocks (downstream dependencies).",
      },
      addBlockedBy: {
        type: "array",
        items: { type: "string" },
        description: "Task ids that block this task (upstream dependencies).",
      },
      metadata: {
        type: "object",
        additionalProperties: true,
        description: "Metadata keys to merge. Set a key to null to delete it.",
      },
    },
    required: ["taskId"],
    additionalProperties: false,
  },

  async call(input: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
    const actorError = await validateTaskActor(context);
    if (actorError) return { content: `Error: ${actorError}`, isError: true };
    try {
      return await withActiveTaskActor(context, async () => {
        const taskId = pickString(input, "taskId")?.trim();
        if (!taskId) return { content: "Error: `taskId` is required.", isError: true };

        const scope = resolveTaskScope(context);
        const taskListId = scope.listId;
        const existing = await getTask(taskListId, taskId);
        if (!existing) return { content: `Task #${taskId} not found`, isError: true };

        // Short-circuit status="deleted": run the cascading delete and
        // return immediately. Any other updates in the same call are
        // ignored — deleting a task means the edits are moot anyway.
        const rawStatus = pickString(input, "status");
        if (rawStatus !== undefined && !UPDATE_STATUSES.has(rawStatus)) {
          return { content: `Error: invalid status '${rawStatus}'.`, isError: true };
        }
        const statusValue = rawStatus as UpdateStatus | undefined;

        if (statusValue === "deleted") {
          let ok: boolean;
          try {
            ok = await deleteTask(taskListId, taskId, scope.actor);
          } catch (error) {
            return { content: `Error: ${error instanceof Error ? error.message : String(error)}`, isError: true };
          }
          return ok
            ? { content: `Task #${taskId} deleted.` }
            : { content: `Failed to delete task #${taskId}.`, isError: true };
        }

        const updates: Partial<Omit<Task, "id">> = {};
        const updatedFields: string[] = [];

        const subject = pickString(input, "subject");
        if (subject !== undefined && subject !== existing.subject) {
          updates.subject = subject;
          updatedFields.push("subject");
        }
        const description = pickString(input, "description");
        if (description !== undefined && description !== existing.description) {
          updates.description = description;
          updatedFields.push("description");
        }
        const activeForm = pickString(input, "activeForm");
        if (activeForm !== undefined && activeForm !== existing.activeForm) {
          updates.activeForm = activeForm;
          updatedFields.push("activeForm");
        }
        if (statusValue !== undefined && statusValue !== existing.status) {
          updates.status = statusValue;
          updatedFields.push("status");
        }
        if (input.metadata && typeof input.metadata === "object" && !Array.isArray(input.metadata)) {
          updates.metadata = mergeMetadata(existing.metadata, input.metadata as Record<string, unknown>);
          updatedFields.push("metadata");
        }

        if (scope.actor && statusValue !== undefined) updates.status = statusValue;
        if (Object.keys(updates).length > 0) {
          try {
            if (scope.actor) await updateTeamTask(taskListId, taskId, scope.actor, updates);
            else await updateTask(taskListId, taskId, updates);
          } catch (error) {
            return { content: `Error: ${error instanceof Error ? error.message : String(error)}`, isError: true };
          }
        }

        // Dependency wires run AFTER the main update so both sides of each
        // block/blockedBy pair see the freshest state. blockTask maintains
        // both directions so the graph stays consistent even if the model
        // only names one side.
        try {
          const addBlocks = pickStringArray(input, "addBlocks");
          if (addBlocks && addBlocks.length > 0) {
            let changed = false;
            for (const downstreamId of addBlocks) {
              if (existing.blocks.includes(downstreamId)) continue;
              const ok = await blockTask(taskListId, taskId, downstreamId, scope.actor);
              if (ok) changed = true;
            }
            if (changed) updatedFields.push("blocks");
          }

          const addBlockedBy = pickStringArray(input, "addBlockedBy");
          if (addBlockedBy && addBlockedBy.length > 0) {
            let changed = false;
            for (const upstreamId of addBlockedBy) {
              if (existing.blockedBy.includes(upstreamId)) continue;
              const ok = await blockTask(taskListId, upstreamId, taskId, scope.actor);
              if (ok) changed = true;
            }
            if (changed) updatedFields.push("blockedBy");
          }
        } catch (error) {
          return { content: `Error: ${error instanceof Error ? error.message : String(error)}`, isError: true };
        }

        if (updatedFields.length === 0) {
          return { content: `Task #${taskId} unchanged.` };
        }
        return { content: `Updated task #${taskId}: ${updatedFields.join(", ")}` };
      });
    } catch (error) {
      return { content: `Error: ${error instanceof Error ? error.message : String(error)}`, isError: true };
    }
  },

  isReadOnly() {
    return false;
  },

  isEnabled() {
    return isTaskGraphEnabled();
  },
};
