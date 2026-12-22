/**
 * The working state a summary brings back.
 *
 * A summary replaces the file contents and the plan the model was working
 * from. After it, the model would read them again before going on. This
 * module puts them back within a budget: the files the summarized messages
 * read or changed, most recent first, as they are on disk now, and the
 * unfinished plan items and the approved plan file. Files whose calls are
 * still in the kept messages are left out; they are there already.
 *
 * `compaction.restoreFiles` and `compaction.restorePlan` turn the two parts
 * off; `compaction.restoreTokens` bounds them, at most a quarter of the
 * auto-compaction threshold so a small window keeps room to work.
 */

import * as fs from "node:fs/promises";
import type { ContentBlockParam, MessageParam } from "@anthropic-ai/sdk/resources/messages.js";
import { harnessSetting } from "../harness/active.js";
import { ensureInsideAllowedRoots, resolveSafePath } from "../tools/pathUtils.js";
import { decodeText } from "../tools/textFormat.js";
import { debugLog } from "../utils/log.js";

/** Calls whose `file_path` names a file the model worked on. */
const FILE_TOOLS = new Set(["Read", "Edit", "MultiEdit", "Write"]);
/** Files larger than this are not brought back whole or in part. */
const MAX_FILE_BYTES = 1_000_000;
/** A restored file shorter than this is not worth its heading. */
const MIN_FILE_CHARS = 200;
const CHARS_PER_TOKEN = 4;

/** Marks the restored part of a summary message. */
export const RESTORED_STATE_HEADING = "[Working state after compaction]";

export interface RestoreOptions {
  cwd: string;
  /** The auto-compaction threshold, which caps the budget. */
  autoCompactThreshold: number;
  /** The open plan items, as text, or undefined without a plan tool or open items. */
  planItems?: () => Promise<string | undefined>;
  /** The approved plan file's path and content, if there is one. */
  planFile?: () => Promise<{ path: string; content: string } | undefined>;
}

function blocksOf(message: MessageParam): ContentBlockParam[] {
  return Array.isArray(message.content) ? message.content : [];
}

/**
 * `file_path` of the file calls in `messages` that succeeded, most recent
 * first, each once. A call that was denied, failed, or has no result yet
 * brings nothing back: its file was never shown to the model.
 */
function filePathsOf(messages: readonly MessageParam[]): string[] {
  const succeeded = new Set<string>();
  for (const message of messages) {
    if (message.role !== "user") continue;
    for (const block of blocksOf(message)) {
      if (block.type === "tool_result" && !block.is_error) succeeded.add(block.tool_use_id);
    }
  }
  const paths: string[] = [];
  for (const message of [...messages].reverse()) {
    if (message.role !== "assistant") continue;
    for (const block of [...blocksOf(message)].reverse()) {
      if (block.type !== "tool_use" || !FILE_TOOLS.has(block.name) || !succeeded.has(block.id)) continue;
      const filePath = (block.input as { file_path?: unknown }).file_path;
      if (typeof filePath === "string" && filePath && !paths.includes(filePath)) paths.push(filePath);
    }
  }
  return paths;
}

/** The budget in tokens: the Agent's, at most a quarter of the auto-compaction threshold. */
export function restoreBudgetTokens(autoCompactThreshold: number): number {
  return Math.min(harnessSetting<number>("compaction.restoreTokens"), Math.floor(autoCompactThreshold / 4));
}

/** The file's lines numbered as Read numbers them, within `maxChars`, and how many lines it has. */
function numberedLines(text: string, maxChars: number): { body: string; shown: number; total: number } {
  const lines = text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n");
  const width = String(lines.length).length;
  const out: string[] = [];
  let used = 0;
  for (const [index, line] of lines.entries()) {
    const numbered = `${String(index + 1).padStart(width, " ")}\t${line.replace(/\r$/, "")}`;
    if (used + numbered.length + 1 > maxChars) break;
    out.push(numbered);
    used += numbered.length + 1;
  }
  return { body: out.join("\n"), shown: out.length, total: lines.length };
}

/** A file's current content for the restored state, or undefined when it cannot or need not be shown. */
async function restoredFile(
  filePath: string,
  cwd: string,
  maxChars: number,
): Promise<{ text: string; chars: number } | undefined> {
  const resolved = resolveSafePath(filePath, cwd);
  try {
    // The file may have been replaced by a link since it was read.
    ensureInsideAllowedRoots(await fs.realpath(resolved), cwd);
    const stat = await fs.stat(resolved);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return undefined;
    const { text } = decodeText(await fs.readFile(resolved), { strict: true });
    if (text.includes("\u0000")) return undefined;
    const { body, shown, total } = numberedLines(text, maxChars);
    if (shown === 0) return undefined;
    const rest =
      shown < total ? `\n[lines ${shown + 1}-${total} left out; Read with offset ${shown + 1} for them]` : "";
    const block = `<file path="${filePath}" lines="${shown < total ? `1-${shown} of ${total}` : total}">\n${body}${rest}\n</file>`;
    return { text: block, chars: block.length };
  } catch {
    return undefined;
  }
}

/**
 * The text that follows a summary: the open plan, the approved plan file,
 * and recently used files, within the budget. Undefined when there is
 * nothing to restore or both parts are off.
 */
export async function restoreWorkingState(
  summarized: readonly MessageParam[],
  kept: readonly MessageParam[],
  options: RestoreOptions,
): Promise<string | undefined> {
  let remaining = restoreBudgetTokens(options.autoCompactThreshold) * CHARS_PER_TOKEN;
  if (remaining <= 0) return undefined;
  const sections: string[] = [];

  if (harnessSetting<boolean>("compaction.restorePlan")) {
    const items = await options.planItems?.().catch(() => undefined);
    if (items && items.length <= remaining) {
      sections.push(items);
      remaining -= items.length;
    }
    const plan = await options.planFile?.().catch(() => undefined);
    if (plan?.content.trim()) {
      // The plan gets at most half of what is left; files need the rest.
      const room = Math.floor(remaining / 2);
      const content =
        plan.content.length > room
          ? `${plan.content.slice(0, room)}\n[… the rest of the plan file is left out]`
          : plan.content;
      if (room >= MIN_FILE_CHARS) {
        const section = `The approved plan (${plan.path}):\n${content}`;
        sections.push(section);
        remaining -= section.length;
      }
    }
  }

  const fileCount = harnessSetting<number>("compaction.restoreFiles");
  const restored: string[] = [];
  if (fileCount > 0) {
    const alreadyKept = new Set(filePathsOf(kept));
    for (const filePath of filePathsOf(summarized)) {
      if (restored.length >= fileCount || remaining < MIN_FILE_CHARS) break;
      if (alreadyKept.has(filePath)) continue;
      // Leave room for the heading and the note on left-out lines.
      const file = await restoredFile(filePath, options.cwd, remaining - 200);
      if (!file) continue;
      restored.push(file.text);
      remaining -= file.chars;
    }
    if (restored.length > 0) {
      sections.push(
        `Files you read or changed before the summary, as they are on disk now (numbered as Read numbers them):\n${restored.join("\n")}`,
      );
    }
  }

  debugLog("compact", "restore", { sections: sections.length, files: restored.length, budgetLeft: remaining });
  if (sections.length === 0) return undefined;
  return [RESTORED_STATE_HEADING, ...sections].join("\n\n");
}
