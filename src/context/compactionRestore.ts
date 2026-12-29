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

import type { ContentBlockParam, MessageParam } from "@anthropic-ai/sdk/resources/messages.js";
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
  /** Space the summary and preserved messages leave for extra context. */
  maxChars?: number;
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
  const paths = new Set<string>();
  for (let index = messages.length - 2; index >= 0; index--) {
    const call = messages[index]!;
    const reply = messages[index + 1]!;
    if (call.role !== "assistant" || reply.role !== "user") continue;
    // Only the adjacent reply can confirm this call. Some providers reuse
    // call ids in later turns, including for rejected requests.
    const succeeded = new Set(
      blocksOf(reply).flatMap((block) => (block.type === "tool_result" && !block.is_error ? [block.tool_use_id] : [])),
    );
    for (const block of [...blocksOf(call)].reverse()) {
      if (block.type !== "tool_use" || !FILE_TOOLS.has(block.name) || !succeeded.has(block.id)) continue;
      const filePath = (block.input as { file_path?: unknown } | undefined)?.file_path;
      if (typeof filePath === "string" && filePath) paths.add(filePath);
    }
  }
  return [...paths];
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
  if (harnessSetting<boolean>("compaction.restorePlan")) {
    const items = await options.planItems?.().catch(() => undefined);
    if (items) add(clip(items, remaining, "\n[… more items omitted]"));
    const readPlan = options.planFile ?? (() => existingPlan((filePath) => readCurrentText(filePath, options)));
    const plan = await readPlan().catch(() => undefined);
    if (plan?.content.trim()) {
      const heading = `The approved plan (${plan.path}):\n`;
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
    const key = (file: string) => resolveSafePath(file, options.cwd);
    const seen = new Set(filePathsOf(kept).map(key));
    for (const filePath of filePathsOf(summarized)) {
      const heading = count ? "" : "Recent files on disk (Read line numbers):\n";
      if (count >= fileCount || remaining <= heading.length || options.signal?.aborted) break;
      const resolved = key(filePath);
      if (seen.has(resolved)) continue;
      seen.add(resolved);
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
