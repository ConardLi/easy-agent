import { realpath } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { isProjectTrusted } from "../config/globalState.js";
import { harnessFor } from "../harness/active.js";
import { hookOffByAgent } from "../harness/resources.js";
import { selectionOffReason } from "../harness/selection.js";
import { hooksGloballyDisabled, refreshHookDisableFromSettings } from "../hooks/settings.js";
import { checkPermission, loadPermissionSettings, type PermissionCheckParams } from "../permissions/permissions.js";
import { lspTool } from "./lspTool.js";
import { harnessValue, type ResolvedHarness } from "../harness/resolve.js";
import { loadSandboxSettings } from "../sandbox/settings.js";
import { findLspServer } from "../services/lsp/runtime.js";
import { runControlledProcess } from "../utils/controlledProcess.js";
import { decodeText, encodeText, withEol } from "./textFormat.js";
import type { ToolContext } from "./Tool.js";

const errorReport = z.object({
  severity: z.literal(1),
  message: z.string(),
  source: z.string().optional(),
  code: z.union([z.string(), z.number()]).optional(),
  range: z.object({
    start: z.object({ line: z.number().int().nonnegative(), character: z.number().int().nonnegative() }),
  }),
});

function* errors(items: unknown[]) {
  for (const item of items) {
    const result = errorReport.safeParse(item);
    if (!result.success) continue;
    const {
      message,
      source,
      code,
      range: { start },
    } = result.data;
    // Line numbers may shift. Compare occurrences so a second copy still counts.
    const key = JSON.stringify([source, code, message]);
    const label = [source, code].filter((value) => value !== undefined).join(" ");
    const description = [label, message]
      .filter(Boolean)
      .join(" ")
      .replace(/\p{Cc}+/gu, " ")
      .slice(0, 400);
    yield { key, text: `${start.line + 1}:${start.character + 1} ${description}` };
  }
}

function newErrors(before: unknown[], after: unknown[], limit: number): string {
  const counts = new Map<string, number>();
  for (const { key } of errors(before)) counts.set(key, (counts.get(key) ?? 0) + 1);
  const lines: string[] = [];
  for (const { key, text } of errors(after)) {
    const count = counts.get(key) ?? 0;
    if (count > 0) counts.set(key, count - 1);
    else lines.push(text);
    if (lines.length === limit) break;
  }
  return lines.length ? "\nNew errors reported by the language server:\n" + lines.join("\n") : "";
}

const FORMAT_LIMIT = 2 * 1024 * 1024;

async function mayDiagnose(file: string, context: ToolContext, signal: AbortSignal): Promise<boolean> {
  const { cwd, sessionId, toolUseId, availableTools } = context;
  if (availableTools && !availableTools.includes(lspTool)) return false;
  const latest = await loadPermissionSettings(cwd);
  const saved = context.permissionSettings as PermissionCheckParams["settings"];
  const decision = await checkPermission({
    tool: lspTool,
    input: { file_path: file },
    cwd,
    sessionId,
    toolUseId,
    signal,
    settings: { ...latest, deny: [...latest.deny, ...(saved?.deny ?? [])] },
    mode: (context.getPermissionMode?.() as PermissionCheckParams["mode"]) ?? saved?.mode,
    sessionRules: context.sessionPermissionRules as PermissionCheckParams["sessionRules"],
  });
  return decision.behavior === "allow" && !signal.aborted;
}

/** One instance per call. Only the bytes committed by the normal guarded write enter the read ledger. */
export class EditFeedback {
  private note = "";
  private report?: () => Promise<string>;

  constructor(private readonly context: ToolContext) {}

  async prepare(file: string, before: Buffer | null, edited: Buffer): Promise<Buffer> {
    this.context.abortSignal?.throwIfAborted();
    const bytes = await this.prepareEdit(file, before, edited);
    // A formatter failure is recoverable. User cancellation must still prevent the commit.
    this.context.abortSignal?.throwIfAborted();
    return bytes;
  }

  private async prepareEdit(file: string, before: Buffer | null, edited: Buffer): Promise<Buffer> {
    const { cwd, abortSignal, getPermissionMode } = this.context;
    if (getPermissionMode?.() === "plan") return edited;
    // The guarded write supplies a canonical file even when the workspace was opened through a link.
    const root = await realpath(cwd).catch(() => undefined);
    if (!root) return edited;
    const path = relative(root, file);
    if (isAbsolute(path) || path === ".." || path.startsWith(".." + sep)) return edited;
    const harness = await harnessFor(cwd).catch(() => undefined);
    if (!harness) return edited;
    const extension = extname(file);
    const command = harnessValue<Record<string, string[]> | undefined>(harness, "tools.formatters")?.[extension];
    let bytes = edited;
    if (command) {
      try {
        bytes = await this.format(extension, command, edited, harness);
        if (!bytes.equals(edited)) this.note = "\nFormatted the file. Read it again for the final text.";
      } catch {
        this.note = "\nFormatting failed. Kept the edit without formatting.";
      }
    }
    if (
      !harnessValue<boolean>(harness, "tools.editDiagnostics") ||
      selectionOffReason(harness, "tools", "LSP") ||
      (before?.length ?? 0) > 4 * 1024 * 1024 ||
      bytes.length > 4 * 1024 * 1024
    )
      return bytes;
    const entry = findLspServer(file);
    if (!entry || entry.client.status !== "ready") return bytes;
    const uri = pathToFileURL(file).href;
    const language = entry.registration.config.extensionToLanguage[extension]!;
    const timeout = AbortSignal.timeout(harnessValue<number>(harness, "tools.diagnosticTimeoutMs"));
    const signal = abortSignal ? AbortSignal.any([abortSignal, timeout]) : timeout;
    // Check the declared workspace path so rules see both the alias and its canonical target.
    if (!(await mayDiagnose(resolve(cwd, path), this.context, signal).catch(() => false))) return bytes;
    const snapshot = async (data: Buffer) =>
      entry.client.diagnostics(uri, language, decodeText(data, { strict: true }).text, signal);
    const previous = before === null ? [] : await snapshot(before).catch(() => undefined);
    this.report = async () => {
      if (signal.aborted || !previous) {
        // A timeout while sampling the old revision must not leave the server on that revision.
        if (!abortSignal?.aborted && entry.client.status === "ready")
          await entry.client.openDocument(uri, language, decodeText(bytes).text);
        return "";
      }
      const current = await snapshot(bytes);
      if (!current) return "";
      return newErrors(previous, current, harnessValue<number>(harness, "tools.diagnosticLimit"));
    };
    return bytes;
  }

  /** Run after the atomic commit. Diagnostic errors cannot turn a successful write into a failed tool call. */
  async finish(): Promise<string> {
    return this.note + (this.report ? await this.report().catch(() => "") : "");
  }

  private async format(
    extension: string,
    command: string[],
    edited: Buffer,
    harness: ResolvedHarness,
  ): Promise<Buffer> {
    const { cwd, abortSignal } = this.context;
    const [executable, ...args] = command;
    if (!executable || !isAbsolute(executable) || edited.length > FORMAT_LIMIT)
      throw new Error("Invalid formatter or input size");
    if (!(await isProjectTrusted(cwd))) {
      this.note = "\nFormatting skipped. The formatter requires a trusted workspace.";
      return edited;
    }
    await refreshHookDisableFromSettings(cwd);
    if (
      (await loadSandboxSettings(cwd)).enabled ||
      harnessValue<boolean>(harness, "sandbox.enabled") ||
      hooksGloballyDisabled(cwd) ||
      hookOffByAgent(`formatter:${extension}`, harness)
    ) {
      this.note = "\nFormatting skipped by sandbox or hook settings.";
      return edited;
    }
    const { text, format } = decodeText(edited, { strict: true });
    if (Buffer.byteLength(text) > FORMAT_LIMIT) throw new Error("Formatter input too large");
    const result = await runControlledProcess({
      executable,
      args,
      cwd,
      signal: abortSignal,
      stdin: text,
      requireFullStdin: true,
      timeoutMs: harnessValue<number>(harness, "tools.formatterTimeoutMs"),
      maxOutputBytes: FORMAT_LIMIT,
    });
    if (
      result.reason !== "completed" ||
      result.exitCode !== 0 ||
      result.stdinError ||
      result.stdoutTruncated ||
      (text.trim() && !result.stdout.trim()) ||
      result.stdout.includes("\0") ||
      result.stdout.includes("\uFFFD")
    ) {
      throw new Error("Invalid formatter result");
    }
    return encodeText(withEol(result.stdout.replace(/^\uFEFF/, ""), format.eol), format);
  }
}
