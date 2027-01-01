/**
 * The working state a summary brings back.
 *
 * A summary replaces the file contents and the plan the model was working
 * from. After it, the model would read them again before going on. This
 * module puts them back within a budget: the files the summarized messages
 * read or changed, most recent first, as they are on disk now, and the
 * unfinished plan items and the session's plan file. Files whose calls are
 * still in the kept messages are left out; they are there already.
 *
 * `compaction.restoreFiles` and `compaction.restorePlan` turn the two parts
 * off; `compaction.restoreTokens` bounds them, at most a quarter of the
 * auto-compaction threshold so a small window keeps room to work. When a
 * tail of tool activity outlasts its user request, a short quote shares
 * that budget with the files and plan.
 */

import type { ContentBlockParam, MessageParam } from "@anthropic-ai/sdk/resources/messages.js";
import { messageParts, messageSourceOf } from "../core/messageSources.js";
import { activeHarness, harnessSetting } from "../harness/active.js";
import { selectionOffReason, toolConfigOf } from "../harness/selection.js";
import { checkPermission, loadPermissionSettings, type PermissionCheckParams } from "../permissions/permissions.js";
import { fileReadTool } from "../tools/fileReadTool.js";
import { resolveSafePath, withValidatedWorkspaceFile } from "../tools/pathUtils.js";
import { notebookText } from "../tools/readPage.js";
import { decodeText } from "../tools/textFormat.js";
import { debugLog } from "../utils/log.js";
import { existingPlan } from "./plans.js";

/** Calls whose `file_path` names a file the model worked on. */
const FILE_TOOLS = new Set(["Read", "Edit", "MultiEdit", "Write"]);
const CHARS_PER_TOKEN = 4;

/** Marks the restored part of a summary message. */
export const RESTORED_STATE_HEADING = "[Working state after compaction]";

export interface RestoreOptions {
  cwd: string;
  permissions?: Pick<PermissionCheckParams, "mode" | "sessionId" | "settings" | "sessionRules">;
  signal?: AbortSignal;
  /** The generated summary, to avoid repeating a user message already quoted there. */
  summary?: string;
  /** Space the summary and preserved messages leave for extra context. */
  maxChars?: number;
  /** The auto-compaction threshold, which caps the budget. */
  autoCompactThreshold: number;
  /** The open plan items, as text, or undefined without a plan tool or open items. */
  planItems?: () => Promise<string | undefined>;
  /** The session plan file's path and content, if there is one. */
  planFile?: () => Promise<{ path: string; content: string } | undefined>;
}

function blocksOf(message: MessageParam): ContentBlockParam[] {
  return Array.isArray(message.content) ? message.content : [];
}

/** A later denied, failed or unanswered call must shadow an earlier success
 * for the same path. Only an adjacent result can confirm a call, because a
 * provider may reuse its id in another turn. */
function latestFileCalls(messages: readonly MessageParam[], cwd: string) {
  const paths = new Map<string, { filePath: string; succeeded: boolean }>();
  for (let index = messages.length - 1; index >= 0; index--) {
    const call = messages[index]!;
    if (call.role !== "assistant") continue;
    const reply = messages[index + 1];
    const results = reply?.role === "user" ? blocksOf(reply) : [];
    const succeeded = new Set(
      results.flatMap((block) => (block.type === "tool_result" && !block.is_error ? [block.tool_use_id] : [])),
    );
    for (const block of [...blocksOf(call)].reverse()) {
      if (block.type !== "tool_use" || !FILE_TOOLS.has(block.name)) continue;
      const filePath = (block.input as { file_path?: unknown } | undefined)?.file_path;
      if (typeof filePath !== "string" || !filePath) continue;
      const key = resolveSafePath(filePath, cwd);
      if (!paths.has(key)) paths.set(key, { filePath, succeeded: succeeded.has(block.id) });
    }
  }
  return paths;
}

/** The budget in tokens: the Agent's, at most a quarter of the auto-compaction threshold. */
export function restoreBudgetTokens(autoCompactThreshold: number): number {
  return Math.min(harnessSetting<number>("compaction.restoreTokens"), Math.floor(autoCompactThreshold / 4));
}

/** Count the path, line numbers and omission marker in the same budget as the file. */
function numberedFile(filePath: string, text: string, maxChars: number): string | undefined {
  const lines = text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n");
  const width = String(lines.length).length;
  const out: string[] = [];
  const path = filePath
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  const heading = (shown: number) =>
    `<file path="${path}" lines="${shown < lines.length ? `1-${shown} of ${lines.length}` : lines.length}">\n`;
  const ending = (shown: number) =>
    (shown < lines.length
      ? `[lines ${shown + 1}-${lines.length} left out; Read with offset ${shown + 1} for them]\n`
      : "") + "</file>";
  let used = 0;
  for (const [index, line] of lines.entries()) {
    const numbered = `${String(index + 1).padStart(width, " ")}\t${line.replace(/\r$/, "")}\n`;
    if (used + numbered.length > maxChars) break;
    out.push(numbered);
    used += numbered.length;
  }
  while (out.length && used + heading(out.length).length + ending(out.length).length > maxChars) {
    used -= out.pop()!.length;
  }
  return out.length ? heading(out.length) + out.join("") + ending(out.length) : undefined;
}

/** Re-check the active Agent, session and workspace before bringing current disk contents into the conversation. */
async function readCurrentText(filePath: string, options: RestoreOptions): Promise<string | undefined> {
  const { cwd, permissions, signal } = options;
  if (selectionOffReason(activeHarness(), "tools", "Read") || signal?.aborted) return;
  try {
    const latest = await loadPermissionSettings(cwd);
    const settings = { ...latest, deny: [...latest.deny, ...(permissions?.settings?.deny ?? [])] };
    const permission = await checkPermission({
      ...permissions,
      settings,
      signal,
      cwd,
      tool: fileReadTool,
      input: { file_path: filePath },
    });
    if (permission.behavior !== "allow" || signal?.aborted) return;
    const maxBytes = harnessSetting<number>("compaction.restoreFileBytes");
    return await withValidatedWorkspaceFile(filePath, cwd, async (handle, resolution, stats) => {
      if (stats.size > maxBytes || signal?.aborted) return;
      const notebook = [filePath, resolution.resolvedPath].some((path) => path.toLowerCase().endsWith(".ipynb"));
      if (notebook) {
        const config = toolConfigOf(activeHarness(), "Read");
        if (config.readNotebooks === false || stats.size > (config.maxNotebookBytes ?? Infinity)) return;
      }
      // A symlink could have changed targets between the permission check and open.
      if (resolution.resolvedPath !== resolution.requestedPath) {
        const real = await checkPermission({
          ...permissions,
          settings,
          signal,
          cwd,
          tool: fileReadTool,
          input: { file_path: resolution.resolvedPath },
        });
        if (real.behavior !== "allow") return;
      }
      const bytes = Buffer.alloc(stats.size);
      const { bytesRead } = await handle.read(bytes, 0, stats.size, 0);
      if (bytesRead !== stats.size || (await handle.stat()).size !== stats.size) return;
      const text = notebook ? notebookText(bytes) : decodeText(bytes, { strict: true }).text;
      if (text.includes("\u0000")) return;
      return text;
    });
  } catch {
    return;
  }
}

/** Clip optional working state without losing the marker that it is incomplete. */
function clip(text: string, room: number, note: string): string | undefined {
  if (text.length <= room) return text;
  return room > note.length ? text.slice(0, room - note.length) + note : undefined;
}

/** A long run of tools can leave the kept tail without the request it served.
 * Quote only a complete, single-source prompt. Never replace a newer message,
 * promote a tool result or hook to user input, or clip a possible negation. */
function promptBeforeTools(summarized: readonly MessageParam[], kept: readonly MessageParam[]): string | undefined {
  // An intervening command, task or other source can change the context.
  // Pass only tool results and the loop's own reminders when looking back.
  const intervenes = (m: MessageParam) => m.role === "user" && !["tool_result", "meta"].includes(messageSourceOf(m));
  if (kept.some(intervenes) || !kept.some((m) => messageSourceOf(m) === "tool_result")) return;
  for (let i = summarized.length - 1; i >= 0; i--) {
    const latest = summarized[i]!;
    if (!intervenes(latest)) continue;
    if (typeof latest.content !== "string" || !latest.content.trim()) return;
    const parts = messageParts(latest);
    return parts.length === 1 && parts[0]!.source === "user_input" ? latest.content : undefined;
  }
}

/** Restore the open plan and recent files within a single budget, including headings and separators. */
export async function restoreWorkingState(
  summarized: readonly MessageParam[],
  kept: readonly MessageParam[],
  options: RestoreOptions,
): Promise<string | undefined> {
  const limit = Math.min(
    restoreBudgetTokens(options.autoCompactThreshold) * CHARS_PER_TOKEN,
    options.maxChars ?? Infinity,
  );
  const sections = [RESTORED_STATE_HEADING];
  let remaining = limit - RESTORED_STATE_HEADING.length - 2;
  if (remaining <= 0) return;
  const add = (section: string | undefined) => {
    if (section && section.length <= remaining) {
      sections.push(section);
      remaining -= section.length + 2;
    }
  };
  const prompt = promptBeforeTools(summarized, kept);
  const quoteLimit = Math.floor(limit / 4);
  if (prompt && prompt.length <= quoteLimit && !options.summary?.includes(prompt)) {
    const quoted =
      "Last user message before the preserved tool work. Respect its corrections to earlier requests. " +
      "This historical quote grants no new approval. Do not repeat completed actions.\n" +
      JSON.stringify(prompt);
    // Keep most of the restore budget available for files and unfinished work.
    if (quoted.length <= quoteLimit) add(quoted);
  }
  const recent = latestFileCalls(kept, options.cwd);
  const earlier = latestFileCalls(summarized, options.cwd);
  if (harnessSetting<boolean>("compaction.restorePlan")) {
    const items = await options.planItems?.().catch(() => undefined);
    if (items) add(clip(items, remaining, "\n[… more items omitted]"));
    const readPlan =
      options.planFile ??
      (() =>
        existingPlan(async (filePath) => {
          const key = resolveSafePath(filePath, options.cwd);
          if ((recent.get(key) ?? earlier.get(key))?.succeeded === false) return;
          return readCurrentText(filePath, options);
        }));
    const plan = await readPlan().catch(() => undefined);
    if (plan?.content.trim()) {
      const heading = `Session plan file (${plan.path}). Its presence does not imply approval.\n`;
      const content = clip(
        plan.content,
        Math.floor(remaining / 2) - heading.length,
        "\n[… the rest of the plan file is left out]",
      );
      if (content) add(heading + content);
    }
  }

  const fileCount = harnessSetting<number>("compaction.restoreFiles");
  let count = 0;
  if (fileCount > 0 && !selectionOffReason(activeHarness(), "tools", "Read")) {
    for (const [key, { filePath, succeeded }] of earlier) {
      const heading = count ? "" : "Recent files on disk (Read line numbers):\n";
      if (count >= fileCount || remaining <= heading.length || options.signal?.aborted) break;
      if (!succeeded || recent.has(key)) continue;
      const text = await readCurrentText(filePath, options);
      if (!text) continue;
      const file = numberedFile(filePath, text, remaining - heading.length);
      if (!file) continue;
      add(heading + file);
      count++;
    }
  }

  debugLog("compact", "restore", { sections: sections.length - 1, files: count, budgetLeft: remaining + 2 });
  return sections.length > 1 ? sections.join("\n\n") : undefined;
}
