/**
 * BashOutput and KillBash: read and stop the commands Bash started with
 * `run_in_background`. Both work on the session's own background commands
 * only, so they need no permission of their own; the command itself went
 * through the permission checks, hooks, and sandbox decision when Bash
 * started it.
 */

import * as fs from "node:fs";
import type { BackgroundCommand } from "./shellSession.js";
import { shellToolLimits } from "./shellToolConfig.js";
import type { Tool, ToolContext, ToolResult } from "./Tool.js";

function describeStatus(entry: BackgroundCommand): string {
  const seconds = Math.round((Date.now() - entry.startedAt) / 1000);
  switch (entry.status) {
    case "running":
      return `running for ${seconds} s`;
    case "completed":
      return "finished with exit code 0";
    case "failed":
      return entry.signal ? `stopped by ${entry.signal}` : `finished with exit code ${entry.exitCode ?? -1}`;
    case "killed":
      return "stopped by KillBash";
  }
}

/** The output written since the last read, at most `limit` bytes of its end, and the new read offset. */
function newOutput(entry: BackgroundCommand, limit: number): { text: string; skipped: number; size: number } {
  let size: number;
  try {
    size = fs.statSync(entry.outputFile).size;
  } catch {
    return { text: "", skipped: 0, size: entry.readOffset };
  }
  const available = size - entry.readOffset;
  if (available <= 0) return { text: "", skipped: 0, size };
  const skipped = Math.max(0, available - limit);
  const length = available - skipped;
  const buffer = Buffer.alloc(length);
  const fd = fs.openSync(entry.outputFile, "r");
  try {
    fs.readSync(fd, buffer, 0, length, entry.readOffset + skipped);
  } finally {
    fs.closeSync(fd);
  }
  let text = buffer.toString("utf8");
  // Start at a whole line when part of the output was skipped.
  if (skipped > 0) {
    const firstBreak = text.indexOf("\n");
    if (firstBreak !== -1 && firstBreak < text.length / 2) text = text.slice(firstBreak + 1);
  }
  return { text, skipped, size };
}

const noSession = (): ToolResult => ({
  content: "Error: there are no background commands in this context.",
  isError: true,
});

export const bashOutputTool: Tool = {
  name: "BashOutput",
  searchHint: "read output of a background shell command",
  shouldDefer: true,
  capabilities: { coordination: true, planModeAllowed: true },
  render: { kind: "generic", summaryKey: "shell_id" },
  description:
    "Read what a command started with Bash run_in_background has printed since you last read it, and whether it is still running. " +
    "Without shell_id, list the background commands of this session. Long new output keeps its end; the whole output stays in the file Bash named.",
  inputSchema: {
    type: "object" as const,
    properties: {
      shell_id: { type: "string", description: "The id Bash returned, such as bash_1" },
    },
    additionalProperties: false,
  },
  async call(input: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
    const shell = context.shell;
    if (!shell) return noSession();
    const id = typeof input.shell_id === "string" ? input.shell_id.trim() : "";
    if (!id) {
      const entries = shell.background.list();
      if (entries.length === 0) return { content: "No background commands in this session." };
      return {
        content: entries.map((entry) => `${entry.id}: ${describeStatus(entry)} — ${entry.command}`).join("\n"),
      };
    }
    const entry = shell.background.get(id);
    if (!entry) return { content: `Error: no background command ${id} in this session.`, isError: true };
    const limit = shellToolLimits("Bash").maxOutputBytes;
    const { text, skipped, size } = newOutput(entry, limit);
    entry.readOffset = size;
    return {
      content: [
        `${entry.id}: ${describeStatus(entry)}`,
        `Command: ${entry.command}`,
        skipped > 0
          ? `[${skipped} earlier bytes of new output are left out; the whole output is in ${entry.outputFile}]`
          : "",
        text ? `\nNew output:\n${text}` : "\nNo new output.",
      ]
        .filter(Boolean)
        .join("\n"),
    };
  },
  isReadOnly: () => true,
  isEnabled: () => shellToolLimits("Bash").background,
  isConcurrencySafe: () => true,
};

export const killBashTool: Tool = {
  name: "KillBash",
  searchHint: "stop a background shell command",
  shouldDefer: true,
  capabilities: { coordination: true, planModeAllowed: true },
  render: { kind: "generic", summaryKey: "shell_id" },
  description:
    "Stop a command started with Bash run_in_background, with the processes it started. Its output stays readable with BashOutput.",
  inputSchema: {
    type: "object" as const,
    properties: {
      shell_id: { type: "string", description: "The id Bash returned, such as bash_1" },
    },
    required: ["shell_id"],
    additionalProperties: false,
  },
  async call(input: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
    const shell = context.shell;
    if (!shell) return noSession();
    const id = typeof input.shell_id === "string" ? input.shell_id.trim() : "";
    const before = shell.background.get(id);
    if (!before) return { content: `Error: no background command ${id} in this session.`, isError: true };
    if (before.status !== "running") return { content: `${id} is no longer running: ${describeStatus(before)}.` };
    const entry = await shell.background.kill(id);
    return { content: `Stopped ${id} (${entry?.command ?? before.command}).` };
  },
  isReadOnly: () => false,
  isEnabled: () => shellToolLimits("Bash").background,
};
