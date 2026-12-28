/**
 * A reminder of the model's unfinished plan.
 *
 * The planning tools (TodoWrite, or TaskCreate and TaskUpdate) keep a plan
 * only as long as the model updates it. When several tool rounds pass
 * without an update while items are still open, the agentic loop adds a
 * hidden message that lists them, so the model either updates the plan or
 * carries on knowingly. `features.planReminder: false` turns it off.
 */

import type { MessageParam } from "@anthropic-ai/sdk/resources/messages.js";
import { harnessSettingFor } from "../harness/active.js";
import { getActiveTeam } from "../state/teamContext.js";
import { getTaskListId, listTasks } from "../state/taskStore.js";
import { getTodos } from "../state/todoStore.js";
import type { Tool } from "../tools/Tool.js";
import { markMessageSource } from "./messageSources.js";

/** Hidden user messages that carry the reminder start with this line. */
export const PLAN_REMINDER_PREFIX = "[plan-reminder]";
/** Tool rounds without a plan update before the reminder. */
export const PLAN_REMINDER_ROUNDS = 8;
/** Open items the reminder lists; the rest are counted. */
const MAX_LISTED_ITEMS = 10;

const PLAN_TOOLS = new Set(["TodoWrite", "TaskCreate", "TaskUpdate"]);

interface OpenItem {
  status: string;
  text: string;
}

/** The plan's open items and the tool that updates it, or undefined when the session has no plan tool. */
async function openPlanItems(
  sessionId: string,
  tools: readonly Tool[],
): Promise<{ items: OpenItem[]; tool: string } | undefined> {
  const enabled = (name: string) => tools.some((tool) => tool.name === name && tool.isEnabled());
  if (enabled("TodoWrite")) {
    const items = getTodos(sessionId)
      .filter((todo) => todo.status !== "completed")
      .map((todo) => ({ status: todo.status, text: todo.content }));
    return { items, tool: "TodoWrite" };
  }
  // A team's shared list is coordinated by its members, not by this reminder.
  if (enabled("TaskUpdate") && getActiveTeam() === null) {
    const tasks = await listTasks(getTaskListId(sessionId));
    const items = tasks
      .filter((task) => task.status !== "completed")
      .sort((a, b) => Number(a.id) - Number(b.id))
      .map((task) => ({ status: task.status, text: `#${task.id} ${task.subject}` }));
    return { items, tool: "TaskUpdate" };
  }
  return undefined;
}

/**
 * The session's unfinished plan items as text, for the state a summary
 * brings back; undefined without a plan tool or open items.
 */
export async function openPlanText(sessionId: string, tools: readonly Tool[]): Promise<string | undefined> {
  const plan = await openPlanItems(sessionId, tools);
  if (!plan || plan.items.length === 0) return undefined;
  const listed = plan.items.slice(0, MAX_LISTED_ITEMS).map((item) => `- [${item.status}] ${item.text}`);
  if (plan.items.length > MAX_LISTED_ITEMS) listed.push(`- and ${plan.items.length - MAX_LISTED_ITEMS} more`);
  return [`Your plan's unfinished items (update them with ${plan.tool}):`, ...listed].join("\n");
}

/** The reminder text for these open items. */
export function formatPlanReminder(items: readonly OpenItem[], tool: string, rounds: number): string {
  const listed = items.slice(0, MAX_LISTED_ITEMS).map((item) => `- [${item.status}] ${item.text}`);
  if (items.length > MAX_LISTED_ITEMS) listed.push(`- and ${items.length - MAX_LISTED_ITEMS} more`);
  return [
    PLAN_REMINDER_PREFIX,
    `Your plan has not been updated in the last ${rounds} tool rounds. Its unfinished items:`,
    ...listed,
    `If it no longer matches your progress, update it with ${tool}: mark finished items completed and the current one in_progress. ` +
      "Otherwise continue. Do not mention this reminder to the user.",
  ].join("\n");
}

/**
 * Counts tool rounds since the last plan update and produces the reminder
 * when one is due. One tracker serves one run of the agentic loop.
 */
export class PlanReminderTracker {
  #roundsSinceUpdate = 0;
  #planUpdated = false;

  /** A plan update, including completion, takes priority over general progress reminders. */
  get planUpdated(): boolean {
    return this.#planUpdated;
  }

  constructor(
    private readonly options: {
      cwd: string;
      sessionId: string;
      rounds?: number;
    },
  ) {}

  /**
   * Record a finished tool round. Returns the hidden message to add before
   * the next model request, or undefined.
   */
  async afterRound(toolNames: readonly string[], tools: readonly Tool[]): Promise<MessageParam | undefined> {
    if (toolNames.some((name) => PLAN_TOOLS.has(name))) {
      this.#planUpdated = true;
      this.#roundsSinceUpdate = 0;
      return undefined;
    }
    this.#roundsSinceUpdate++;
    const rounds = this.options.rounds ?? PLAN_REMINDER_ROUNDS;
    if (this.#roundsSinceUpdate < rounds) return undefined;
    const on = await harnessSettingFor<boolean>(this.options.cwd, "features.planReminder").catch(() => true);
    if (on === false) return undefined;
    const plan = await openPlanItems(this.options.sessionId, tools).catch(() => undefined);
    if (!plan || plan.items.length === 0) return undefined;
    this.#roundsSinceUpdate = 0;
    return markMessageSource({ role: "user", content: formatPlanReminder(plan.items, plan.tool, rounds) }, "meta");
  }
}
