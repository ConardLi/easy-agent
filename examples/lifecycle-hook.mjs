#!/usr/bin/env node
/**
 * In-process hooks defined with the Easy Agent SDK.
 *
 *   node examples/lifecycle-hook.mjs "Summarize README.md"
 *
 * Observes one session: each model request (attempts, tokens, duration),
 * each permission decision, and the end of the session, and prints a line
 * to stderr for each. Hooks only observe: they get a frozen copy of each
 * event, run after the fact, and nothing they do or throw changes a
 * request, a decision, or the session's result.
 *
 * Needs a configured model (see docs/model-profiles.md). Uses only the
 * package's public entries and Node built-ins; see docs/sdk.md. In a
 * checkout of this repository, run `npm run build` first.
 */

import { createAgentRuntime } from "eagent/sdk";
import { defineHook } from "eagent/sdk/experimental";

/** @param {string} line */
const log = (line) => process.stderr.write(`[hook] ${line}\n`);

const hooks = [
  defineHook({
    id: "request-log",
    event: "request.after",
    run(event) {
      const tokens = `${event.usage.input_tokens ?? 0} in / ${event.usage.output_tokens ?? 0} out`;
      log(
        `${event.purpose} request ${event.outcome} after ${event.attempts} attempt(s), ${tokens}, ${event.durationMs} ms`,
      );
    },
  }),
  defineHook({
    id: "permission-log",
    event: "permission.decided",
    run(event) {
      const step = event.resolution ? ` (${event.resolution.step})` : "";
      log(`${event.toolName}: ${event.behavior}${step} — ${event.reason}`);
    },
  }),
  defineHook({
    id: "session-end",
    event: "session.end",
    run(event) {
      log(`session ${event.sessionId} ended`);
    },
  }),
];

const runtime = await createAgentRuntime({ cwd: process.cwd(), hooks });
try {
  const session = await runtime.createSession({ persist: false });
  session.subscribe((event) => {
    if (event.type === "text_delta") process.stdout.write(event.text);
  });
  const result = await session.send(process.argv.slice(2).join(" ") || "Summarize README.md");
  process.stdout.write(`\n[stopped: ${result.reason}]\n`);
  await session.close();
} finally {
  // Waits for the hooks to receive every event, session.end included.
  await runtime.dispose();
}
