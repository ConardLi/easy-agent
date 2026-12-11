#!/usr/bin/env node
/**
 * A prompt section and a context source defined with the Easy Agent SDK.
 *
 *   node examples/prompt-context.mjs "What should I work on next?"
 *
 * Adds one fixed prompt section and one context source to a runtime in the
 * current directory, sends one prompt, and prints the reply. The source is
 * evaluated at the start of every turn; when its text changes, the model
 * gets the new text as a context update and the cached system prompt stays
 * as it was.
 *
 * Needs a configured model (see docs/model-profiles.md). Uses only the
 * package's public entries and Node built-ins; see docs/sdk.md. In a
 * checkout of this repository, run `npm run build` first.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createAgentRuntime } from "eagent/sdk";
import { defineContextSource, definePromptSection } from "eagent/sdk/experimental";

const workingAgreement = definePromptSection({
  name: "working_agreement",
  title: "Working agreement",
  // Right after the environment section of the system prompt.
  after: "environment",
  text: "Name the file you plan to change before you change it.",
});

const todoList = defineContextSource({
  name: "todo",
  title: "Open items in TODO.md",
  evaluation: "turn",
  maxChars: 2_000,
  async load(context) {
    try {
      const text = await readFile(join(context.cwd, "TODO.md"), { encoding: "utf8", signal: context.signal });
      return text
        .split("\n")
        .filter((line) => line.startsWith("- [ ]"))
        .join("\n");
    } catch {
      // No TODO.md: leave the source out of the prompt.
      return null;
    }
  },
});

const runtime = await createAgentRuntime({
  cwd: process.cwd(),
  promptSections: [workingAgreement],
  contextSources: [todoList],
});
try {
  const session = await runtime.createSession({ persist: false });
  session.subscribe((event) => {
    if (event.type === "text_delta") process.stdout.write(event.text);
  });
  const result = await session.send(process.argv.slice(2).join(" ") || "What should I work on next?");
  process.stdout.write(`\n[stopped: ${result.reason}]\n`);
  // Where the two components went in the request, as `/context` shows them.
  const context = await session.getContext();
  const system = context.categories.find((category) => category.id === "system");
  for (const item of system?.items ?? []) {
    if (item.source === "sdk") process.stderr.write(`[context] ${item.label}: ${item.tokens} tokens\n`);
  }
  await session.close();
} finally {
  await runtime.dispose();
}
