#!/usr/bin/env node
/**
 * One Agent defined in code with the Easy Agent SDK.
 *
 *   node examples/define-harness.mjs "How many lines does README.md have?"
 *
 * `defineHarness()` puts settings and code components together: this Agent
 * builds on the built-in `default`, leaves out the web tools, adds a
 * read-only tool, a prompt section, a permission step that keeps pushes
 * out, and a hook that logs each permission decision. The runtime installs
 * all of it; the inventory names where each component comes from.
 *
 * The functions run in this Node process. Permission checks, workspace
 * trust, and the sandbox still apply to what the Agent does with them.
 *
 * Needs a configured model (see docs/model-profiles.md). Uses only the
 * package's public entries and Node built-ins; see docs/sdk.md. In a
 * checkout of this repository, run `npm run build` first.
 */

import { readFile } from "node:fs/promises";
import { createAgentRuntime } from "eagent/sdk";
import {
  defineHarness,
  defineHook,
  definePermissionStep,
  definePromptSection,
  defineTool,
} from "eagent/sdk/experimental";

const countLines = defineTool({
  name: "CountLines",
  description: "Count the lines of a text file in the workspace.",
  inputSchema: {
    type: "object",
    properties: { path: { type: "string", description: "File path, relative to the workspace" } },
    required: ["path"],
    additionalProperties: false,
  },
  capabilities: { reads: "workspace", planModeAllowed: true, targets: { pathKeys: ["path"] } },
  render: { kind: "read", summaryKey: "path" },
  readOnly: true,
  concurrencySafe: true,
  /** @param {{ path: string }} input */
  async call(input, context) {
    const file = await context.services.resolveWorkspacePath(input.path);
    const text = await readFile(file, { encoding: "utf8", signal: context.signal });
    return `${input.path}: ${text.split("\n").length} lines`;
  },
});

const reviewer = defineHarness({
  name: "reviewer",
  description: "Reads and reports; never pushes.",
  extends: "default",
  spec: { tools: { exclude: ["WebFetch", "WebSearch"] } },
  tools: [countLines],
  promptSections: [
    definePromptSection({
      name: "review_style",
      after: "environment",
      text: "Report findings as a short list. Quote file names exactly.",
    }),
  ],
  permissionSteps: [
    definePermissionStep({
      id: "no-push",
      before: "read-only",
      decide(call) {
        if (call.targets.command && /^\s*git\s+push\b/.test(call.targets.command)) {
          return { behavior: "deny", reason: "this agent never pushes" };
        }
        return undefined;
      },
    }),
  ],
  hooks: [
    defineHook({
      id: "decisions",
      event: "permission.decided",
      run(event) {
        process.stderr.write(`[decision] ${event.toolName}: ${event.behavior}\n`);
      },
    }),
  ],
});

const runtime = await createAgentRuntime({ cwd: process.cwd(), harness: reviewer });
try {
  for (const component of (await runtime.getInventory()).codeComponents) {
    process.stderr.write(`[component] ${component.id} from ${component.source} ${component.harness ?? ""}\n`);
  }
  const session = await runtime.createSession({ persist: false });
  session.subscribe((event) => {
    if (event.type === "text_delta") process.stdout.write(event.text);
    if (event.type === "tool_completed") {
      const output = typeof event.result.content === "string" ? event.result.content : "(blocks)";
      process.stderr.write(`[${event.name}] ${output}\n`);
    }
  });
  const result = await session.send(process.argv.slice(2).join(" ") || "How many lines does README.md have?");
  process.stdout.write(`\n[stopped: ${result.reason}]\n`);
  await session.close();
} finally {
  await runtime.dispose();
}
