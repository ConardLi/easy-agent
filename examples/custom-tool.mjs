#!/usr/bin/env node
/**
 * A tool defined with the Easy Agent SDK.
 *
 *   node examples/custom-tool.mjs "How many lines does README.md have?"
 *
 * Adds one read-only tool to a runtime in the current directory, sends one
 * prompt, and prints the reply. The model calls the tool like a built-in
 * one; because it is read-only, calls run without confirmation.
 *
 * Needs a configured model (see docs/model-profiles.md). Uses only the
 * package's public entries and Node built-ins; see docs/sdk.md. In a
 * checkout of this repository, run `npm run build` first.
 */

import { readFile } from "node:fs/promises";
import { createAgentRuntime } from "eagent/sdk";
import { defineTool } from "eagent/sdk/experimental";

const countLines = defineTool({
  name: "CountLines",
  description: "Count the lines of a text file in the workspace.",
  inputSchema: {
    type: "object",
    properties: { path: { type: "string", description: "File path, relative to the workspace" } },
    required: ["path"],
    additionalProperties: false,
  },
  // What the tool touches, and where its target is in the input. Permission
  // checks read this; it does not confine the function below.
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

const runtime = await createAgentRuntime({ cwd: process.cwd(), tools: [countLines] });
try {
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
