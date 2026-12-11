#!/usr/bin/env node
/**
 * A permission step defined with the Easy Agent SDK.
 *
 *   node examples/permission-step.mjs "Fix the typo in src/app.js"
 *
 * Adds one restrictive step to a runtime in the current directory: files
 * may change only under docs/, and the agent never pushes. Everything else
 * is left to the built-in steps. Sends one prompt and prints the reply and
 * each tool result.
 *
 * A step can deny anything. Its allow never gets past deny rules, Plan Mode,
 * or the other boundaries listed in docs/sdk.md, and a step that throws or
 * times out denies the call.
 *
 * Needs a configured model (see docs/model-profiles.md). Uses only the
 * package's public entries and Node built-ins; see docs/sdk.md. In a
 * checkout of this repository, run `npm run build` first.
 */

import path from "node:path";
import { createAgentRuntime } from "eagent/sdk";
import { definePermissionStep } from "eagent/sdk/experimental";

const docsOnly = definePermissionStep({
  id: "docs-only",
  description: "File changes only under docs/; never push.",
  // Before the read-only fast path, so it sees every call that is not a
  // coordination or always-ask call.
  before: "read-only",
  decide(call, context) {
    if (call.targets.command && /^\s*git\s+push\b/.test(call.targets.command)) {
      return { behavior: "deny", reason: "this agent never pushes" };
    }
    if (!call.capabilities.writes || call.targets.paths.length === 0) return undefined;
    const docs = path.join(context.cwd, "docs") + path.sep;
    const outside = call.targets.paths.filter((target) => !path.resolve(context.cwd, target).startsWith(docs));
    if (outside.length > 0) {
      return { behavior: "deny", reason: `only files under docs/ may change, not ${outside.join(", ")}` };
    }
    // Nothing returned: the built-in steps decide, so a write under docs/
    // still asks for confirmation unless a rule allows it.
    return undefined;
  },
});

const runtime = await createAgentRuntime({ cwd: process.cwd(), permissionSteps: [docsOnly] });
try {
  const session = await runtime.createSession({ persist: false });
  session.subscribe((event) => {
    if (event.type === "text_delta") process.stdout.write(event.text);
    if (event.type === "tool_completed") {
      const output = typeof event.result.content === "string" ? event.result.content : "(blocks)";
      process.stderr.write(`[${event.name}] ${output}\n`);
    }
  });
  const result = await session.send(process.argv.slice(2).join(" ") || "Fix the typo in src/app.js");
  process.stdout.write(`\n[stopped: ${result.reason}]\n`);
  await session.close();
} finally {
  await runtime.dispose();
}
