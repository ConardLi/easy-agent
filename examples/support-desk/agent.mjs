#!/usr/bin/env node
/**
 * A support desk Agent: answers a shop's customers from an FAQ and an order
 * list, and opens tickets. Nothing in it writes code or runs commands.
 *
 *   node examples/support-desk/agent.mjs "My lamp from order A-1001 has not arrived."
 *
 * `defineHarness()` builds it on the built-in `minimal` and keeps only its own
 * three tools, so the model gets no file, shell, or web tool. Its own identity
 * and instructions replace the built-in coding ones. It adds a prompt
 * section with the desk's policy, a context source with the open tickets
 * (read again every turn), a permission step that decides which tickets may be
 * opened, and two hooks: an audit line per permission decision and a usage
 * total at the end. The data lives in `data/` next to this file, or in the
 * directory `SUPPORT_DESK_DATA` names; tickets go to `tickets/` in it.
 *
 * The functions run in this Node process. The runtime's workspace is the data
 * directory, which belongs to this program, so it is trusted for this process
 * (`trust: "session"`). In an untrusted workspace a step's "allow" for a call
 * that changes something becomes a confirmation, and deny rules in the
 * settings win over any step, so a rule `OpenTicket(A-1004)` still stops it.
 *
 * Needs a configured model (see docs/model-profiles.md). Uses only the
 * package's public entries and Node built-ins; see examples/README.md. In a
 * checkout of this repository, run `npm run build` first.
 */

import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentRuntime } from "eagent/sdk";
import {
  defineContextSource,
  defineHarness,
  defineHook,
  definePermissionStep,
  definePromptSection,
  defineTool,
} from "eagent/sdk/experimental";

const dataDir = path.resolve(process.env.SUPPORT_DESK_DATA ?? fileURLToPath(new URL("./data/", import.meta.url)));
const ticketsDir = path.join(dataDir, "tickets");

/**
 * The rows of orders.csv by order number.
 * @param {AbortSignal} signal
 */
async function readOrders(signal) {
  const text = await readFile(path.join(dataDir, "orders.csv"), { encoding: "utf8", signal });
  const [header, ...rows] = text
    .trim()
    .split("\n")
    .map((line) => line.trim().split(","));
  return new Map(rows.map((row) => [row[0], Object.fromEntries(header.map((key, i) => [key, row[i]]))]));
}

const searchFaq = defineTool({
  name: "SearchFaq",
  description: "Search the shop's FAQ. Returns the entries that match the words of the query.",
  inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
  capabilities: { reads: "workspace", planModeAllowed: true },
  readOnly: true,
  /** @param {{ query: string }} input */
  async call(input, context) {
    const faq = await readFile(path.join(dataDir, "faq.md"), { encoding: "utf8", signal: context.signal });
    const words = input.query
      .toLowerCase()
      .split(/\W+/)
      .filter((word) => word.length > 3);
    const hits = faq.split(/^# /m).filter((entry) => words.some((word) => entry.toLowerCase().includes(word)));
    return hits.length > 0 ? hits.map((entry) => `# ${entry.trim()}`).join("\n\n") : "No FAQ entry matches.";
  },
});

const lookupOrder = defineTool({
  name: "LookupOrder",
  description: "Look up an order by its number, such as A-1001.",
  inputSchema: { type: "object", properties: { order: { type: "string" } }, required: ["order"] },
  capabilities: { reads: "workspace", planModeAllowed: true },
  readOnly: true,
  async call(input, context) {
    const order = (await readOrders(context.signal)).get(String(input.order));
    return order ? JSON.stringify(order) : `There is no order ${input.order}.`;
  },
});

const openTicket = defineTool({
  name: "OpenTicket",
  description: "Open a ticket for the team about an order. Returns the ticket number.",
  inputSchema: {
    type: "object",
    properties: {
      order: { type: "string" },
      priority: { type: "string", enum: ["normal", "high", "urgent"] },
      summary: { type: "string" },
    },
    required: ["order", "priority", "summary"],
  },
  // It writes in the workspace; rules can name the order: `OpenTicket(A-1004)`.
  capabilities: { writes: "workspace", targets: { ruleTargetKey: "order" } },
  async call(input, context) {
    await mkdir(ticketsDir, { recursive: true });
    const number = `${input.order}-${(await readdir(ticketsDir)).length + 1}`;
    const file = await context.services.resolveWorkspacePath(path.join("tickets", `${number}.json`));
    await writeFile(file, `${JSON.stringify({ ...input, opened: new Date().toISOString() }, null, 2)}\n`);
    return `Opened ticket ${number} (${input.priority}).`;
  },
});

// Which tickets may be opened. Read-only calls are left to the built-in steps.
const ticketPolicy = definePermissionStep({
  id: "ticket-policy",
  description: "Tickets only for known orders; urgent cases go to a person.",
  before: "read-only",
  async decide(call, context) {
    if (call.toolName !== "OpenTicket") return undefined;
    if (call.input.priority === "urgent") return { behavior: "deny", reason: "urgent cases go to a person by phone" };
    const known = (await readOrders(context.signal)).has(String(call.input.order));
    return known ? "allow" : { behavior: "deny", reason: `there is no order ${call.input.order}` };
  },
});

const usage = { requests: 0, input: 0, output: 0 };

const supportDesk = defineHarness({
  name: "support-desk",
  description: "Answers customers from the FAQ and the order list; opens tickets.",
  extends: "minimal",
  spec: {
    tools: { include: ["SearchFaq", "LookupOrder", "OpenTicket"] },
    prompt: {
      identity:
        "You are the support desk assistant of a small online shop. Answer customers politely and briefly, with the tools you are given.",
      instructions:
        "Look up what the customer asks about before you answer. When a tool fails or finds nothing, say what you could not check instead of guessing.",
    },
    context: { agentMd: false, environment: false },
  },
  tools: [searchFaq, lookupOrder, openTicket],
  promptSections: [
    definePromptSection({
      name: "desk_policy",
      title: "Desk policy",
      text: "Answer from the FAQ and the order list only, and say so when they do not cover a question. Quote order numbers exactly. Open a ticket when the customer needs the team, and give them its number. Never promise a refund or a date the FAQ does not give.",
    }),
  ],
  contextSources: [
    defineContextSource({
      name: "open_tickets",
      title: "Open tickets",
      evaluation: "turn",
      async load() {
        const files = await readdir(ticketsDir).catch(() => []);
        return files.length > 0 ? files.map((file) => `- ${path.basename(file, ".json")}`).join("\n") : "None.";
      },
    }),
  ],
  permissionSteps: [ticketPolicy],
  hooks: [
    defineHook({
      id: "audit",
      event: "permission.decided",
      run(event) {
        process.stderr.write(`[audit] ${event.toolName}: ${event.behavior} (${event.resolution?.step ?? "-"})\n`);
      },
    }),
    defineHook({
      id: "usage",
      event: "request.after",
      run(event) {
        usage.requests += 1;
        usage.input += Number(event.usage.input_tokens ?? 0);
        usage.output += Number(event.usage.output_tokens ?? 0);
      },
    }),
  ],
});

const runtime = await createAgentRuntime({ cwd: dataDir, trust: "session", harness: supportDesk });
try {
  const session = await runtime.createSession({
    persist: false,
    // Nothing here should need a confirmation; if something does, say no.
    handlers: {
      permission(request) {
        process.stderr.write(`[permission] ${request.toolName}: denied, the desk confirms nothing\n`);
        return { decision: "deny" };
      },
    },
  });
  session.subscribe((event) => {
    if (event.type === "text_delta") process.stdout.write(event.text);
    if (event.type === "tool_completed") {
      const output = typeof event.result.content === "string" ? event.result.content : "(blocks)";
      process.stderr.write(`[${event.name}] ${output}\n`);
    }
  });
  const prompt = process.argv.slice(2).join(" ") || "My desk lamp from order A-1001 has not arrived. Where is it?";
  const result = await session.send(prompt);
  process.stdout.write(`\n[stopped: ${result.reason}]\n`);
  await session.close();
} finally {
  // Hooks get their events after the fact; dispose() waits until they have all arrived.
  await runtime.dispose();
}
process.stderr.write(`[usage] ${usage.requests} model request(s), ${usage.input} in / ${usage.output} out tokens\n`);
