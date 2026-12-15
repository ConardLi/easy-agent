#!/usr/bin/env node
/**
 * The smallest complete Agent: the built-in `minimal` plus one prompt section.
 *
 *   node examples/minimal-agent.mjs "Add a .gitignore for a Node project"
 *   node examples/minimal-agent.mjs --yes "Add a .gitignore for a Node project"   # approve every confirmation
 *
 * `minimal` keeps four tools (Read, Write, Edit, Bash) and a short identity,
 * and sets every feature and context source itself, so a later version of
 * Easy Agent does not change what it sends. `defineHarness()` builds on it
 * with one prompt section; everything else comes from the preset.
 *
 * Calls that change something ask for confirmation. Without `--yes` this
 * program denies every confirmation; with it, it approves each one once.
 * This code runs in this Node process; permission checks, workspace trust,
 * and the sandbox apply to what the Agent does, as for any Agent.
 *
 * Needs a configured model (see docs/model-profiles.md). Uses only the
 * package's public entries; see examples/README.md. In a checkout of this
 * repository, run `npm run build` first.
 */

import { createAgentRuntime } from "eagent/sdk";
import { defineHarness, definePromptSection } from "eagent/sdk/experimental";

const args = process.argv.slice(2);
const approve = args.includes("--yes");
const prompt = args.filter((arg) => arg !== "--yes").join(" ") || "Add a .gitignore for a Node project.";

const agent = defineHarness({
  name: "my-agent",
  description: "minimal, with a house style.",
  extends: "minimal",
  promptSections: [
    definePromptSection({
      name: "house_style",
      after: "environment",
      text: "Keep each change small. When you are done, list the files you changed, one per line.",
    }),
  ],
});

const runtime = await createAgentRuntime({ cwd: process.cwd(), harness: agent });
try {
  const session = await runtime.createSession({
    persist: false,
    handlers: {
      permission(request) {
        const answer = approve ? "approved" : "denied";
        process.stderr.write(`[permission] ${request.toolName} ${request.summary}: ${answer}\n`);
        return { decision: approve ? "allow_once" : "deny" };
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
  const result = await session.send(prompt);
  process.stdout.write(`\n[stopped: ${result.reason}]\n`);
  await session.close();
} finally {
  await runtime.dispose();
}
