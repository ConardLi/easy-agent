#!/usr/bin/env node
/**
 * A compaction strategy defined with the Easy Agent SDK.
 *
 *   node examples/custom-compaction.mjs "First prompt" "Second prompt"
 *
 * Gives a runtime in the current directory a strategy that summarizes without
 * a model request: it lists the earlier prompts and keeps the last exchange
 * as it is. The example sends each prompt as a turn, runs `/compact`, and
 * prints what the `compacted` event reports. Automatic compaction and
 * compaction after a prompt-too-long error use the same strategy.
 *
 * Needs a configured model (see docs/model-profiles.md). Uses only the
 * package's public entries and Node built-ins; see docs/sdk.md. In a
 * checkout of this repository, run `npm run build` first.
 */

import { createAgentRuntime } from "eagent/sdk";
import { defineCompactionStrategy } from "eagent/sdk/experimental";

/**
 * A prompt the user typed, as opposed to a message that carries tool results.
 * @param {{ role: string, content: string | ReadonlyArray<{ type: string, text?: string }> }} message
 * @returns {string | null}
 */
function promptText(message) {
  if (message.role !== "user") return null;
  if (typeof message.content === "string") return message.content;
  if (message.content.some((block) => block.type === "tool_result")) return null;
  return message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

const recentPrompts = defineCompactionStrategy({
  id: "recent-prompts",
  description: "Lists earlier prompts and keeps the last exchange as it is.",
  compact({ messages, instructions, budget, estimateTokens }) {
    // Keep everything from the last prompt on. Starting at a prompt keeps each
    // tool call together with its result, and keeps a pending prompt last.
    let start = messages.length;
    while (start > 0 && promptText(messages[start - 1]) === null) start -= 1;
    start = Math.max(start - 1, 0);
    const kept = messages.slice(start);
    const earlier = messages.slice(0, start).flatMap((message) => promptText(message) ?? []);
    const summary = [
      earlier.length > 0 ? "Earlier prompts:" : "No earlier prompts.",
      ...earlier.map((prompt) => `- ${prompt.split("\n")[0].slice(0, 200)}`),
      ...(instructions ? [`Focus requested: ${instructions}`] : []),
    ].join("\n");
    // The runtime rejects a result over the budget and leaves the conversation as it was.
    const tokens = estimateTokens(kept) + budget.systemPromptTokens;
    if (tokens > budget.maxTokens)
      process.stderr.write(`[compaction] the last exchange alone needs ${tokens} tokens\n`);
    return { summary, messages: kept };
  },
});

const runtime = await createAgentRuntime({ cwd: process.cwd(), compaction: recentPrompts });
try {
  const session = await runtime.createSession({ persist: false });
  session.subscribe((event) => {
    if (event.type === "compacted" && event.strategy) {
      const { id, trigger, tokensBefore, tokensAfter } = event.strategy;
      process.stdout.write(`[${id}, ${trigger}] ${tokensBefore} -> ${tokensAfter} tokens\n${event.summary}\n`);
    }
    if (event.type === "command_output") process.stdout.write(`${event.message}\n`);
  });
  const prompts = process.argv.slice(2);
  for (const prompt of prompts.length > 0 ? prompts : ["What is in README.md?", "And in package.json?"]) {
    const result = await session.send(prompt);
    process.stdout.write(`[turn: ${result.reason}]\n`);
  }
  await session.send("/compact keep file names");
  process.stdout.write(`[messages after compaction: ${session.getState().messages.length}]\n`);
  await session.close();
} finally {
  await runtime.dispose();
}
