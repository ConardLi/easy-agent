/**
 * The files a session has read, so Edit, MultiEdit, and Write change only
 * files the model has seen, and only as they were when it saw them.
 *
 * Read records a file's content digest and modification time. A successful
 * Edit, MultiEdit, or Write records what it wrote, so the model can keep
 * changing a file without reading it again. A file whose bytes differ from
 * the recorded ones has been changed by something else since: the user, a
 * command, or another tool.
 */

import { createHash } from "node:crypto";
import { isAbsolute, relative } from "node:path";
import { resolveSafePath } from "./pathUtils.js";
import { harnessSetting, harnessSettingFor } from "../harness/active.js";

interface ReadRecord {
  digest: string;
  mtimeMs: number;
}

export type ReadState = "read" | "unread" | "changed";

function digestOf(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export class FileReadLedger {
  readonly #records = new Map<string, ReadRecord>();

  /** Note that the file at `resolvedPath` was read, or written, with these bytes. */
  record(resolvedPath: string, data: Uint8Array, mtimeMs = Date.now()): void {
    this.recordDigest(resolvedPath, digestOf(data), mtimeMs);
  }

  /** A streamed read covers every byte but retains only the requested page. */
  recordDigest(resolvedPath: string, digest: string, mtimeMs: number): void {
    this.#records.set(resolvedPath, { digest, mtimeMs });
  }

  /** Whether the file at `resolvedPath`, now holding `data`, was read and has not changed since. */
  state(resolvedPath: string, data: Uint8Array): ReadState {
    const record = this.#records.get(resolvedPath);
    if (!record) return "unread";
    return record.digest === digestOf(data) ? "read" : "changed";
  }

  /** When the file at `resolvedPath` was last read or written by a tool. */
  readAt(resolvedPath: string): number | undefined {
    return this.#records.get(resolvedPath)?.mtimeMs;
  }

  forget(resolvedPath: string): void {
    this.#records.delete(resolvedPath);
  }

  clear(): void {
    this.#records.clear();
  }

  /** A ledger that starts with this one's records and is changed apart from it. */
  clone(): FileReadLedger {
    const copy = new FileReadLedger();
    for (const [filePath, record] of this.#records) copy.#records.set(filePath, { ...record });
    return copy;
  }

  get size(): number {
    return this.#records.size;
  }
}

/** Thrown when a file must be read, or read again, before it is changed. */
export class FileNotReadError extends Error {}

/** Whether the active Agent requires a Read before a change, for tool descriptions (`tools.readBeforeEdit`). */
export function readBeforeEditActive(): boolean {
  return harnessSetting<boolean>("tools.readBeforeEdit") !== false;
}

/** Whether the Agent requires a Read before Edit, MultiEdit, or Write changes a file (`tools.readBeforeEdit`). */
export async function readBeforeEditEnabled(cwd: string): Promise<boolean> {
  return (await harnessSettingFor<boolean>(cwd, "tools.readBeforeEdit").catch(() => true)) !== false;
}

/**
 * Throw `FileNotReadError` when `ledger` says the file holding `data` was not
 * read, or changed after it was read. `action` names the change for the
 * message ("edit", "overwrite").
 */
export function requireRead(
  ledger: FileReadLedger,
  resolvedPath: string,
  requestedPath: string,
  data: Uint8Array,
  action: string,
  cwd: string,
): void {
  const state = ledger.state(resolvedPath, data);
  if (state === "read") return;

  // Give the next Read a reusable path without copying a long workspace prefix.
  // Keep the requested alias, including paths in additional allowed directories.
  let target = requestedPath;
  if (isAbsolute(requestedPath)) {
    const local = relative(cwd, requestedPath);
    if (local && !local.startsWith("..") && !isAbsolute(local) && resolveSafePath(local, cwd) === requestedPath)
      target = local;
  }
  if (state === "unread") {
    throw new FileNotReadError(
      `${target} has not been read in this session. Read it before you ${action} it. Use the Read tool on this file. Shell output and search results do not count as a Read.`,
    );
  }
  if (state === "changed") {
    throw new FileNotReadError(
      `${target} has changed since you last read it (by the user, a command, or another tool). Read it again before you ${action} it. Use the Read tool and base the change on the current content.`,
    );
  }
}
