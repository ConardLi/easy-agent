/**
 * Reading a session's records back: pages of a record file by byte offset,
 * or of the in-memory journal by sequence number.
 *
 * A file cursor (`f:<offset>`) is the byte offset after the last line a page
 * consumed. The writer only appends whole lines, so a page that stops at a
 * line boundary never repeats or skips a record when more are appended while
 * it is read; a line without its newline yet (being written, or cut short by
 * a crash) is left for a later page. Lines that are not JSON are skipped and
 * counted, and line types a reader does not know are skipped silently.
 *
 * Content lines are found through an index of their offsets per file, built
 * on demand and extended as the file grows.
 */

import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import { type ContentBlob, rebuildBody, type RequestContent } from "./content.js";
import { DECISION_KINDS, type DecisionKind, type DecisionRecord } from "./decisionTypes.js";
import type { JournalEntry } from "./journal.js";
import type { RequestPurpose, RequestTokenCount } from "./requestTrace.js";
import {
  REQUEST_PURPOSES,
  summarizeRequest,
  TRACE_ENTRY_KINDS,
  type TraceContentStatus,
  type TraceEntry,
  type TraceEntryKind,
  type TracePage,
  type TraceQuery,
  type TraceRedaction,
  type TraceRequestContent,
  type TraceRequestSummary,
} from "./traceView.js";

export const DEFAULT_TRACE_LIMIT = 100;
export const MAX_TRACE_LIMIT = 500;
export const DEFAULT_TRACE_BYTES = 1024 * 1024;
export const MIN_TRACE_BYTES = 1024;
export const MAX_TRACE_BYTES = 8 * 1024 * 1024;
/** Bytes of file one page reads at most; a filter that matches little returns a page with `hasMore`. */
const MAX_SCAN_BYTES = 32 * 1024 * 1024;
const CHUNK_BYTES = 256 * 1024;
const MAX_INDEXES = 4;

export type TraceReadErrorCode = "invalid_argument" | "aborted" | "trace";

/** A query that is not valid, a read that was cancelled, or a file that cannot be read as the session's. */
export class TraceReadError extends Error {
  readonly code: TraceReadErrorCode;

  constructor(code: TraceReadErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "TraceReadError";
    this.code = code;
  }
}

export interface NormalizedTraceQuery {
  cursor: { kind: "f" | "m"; position: number } | null;
  limit: number;
  maxBytes: number;
  kinds: ReadonlySet<TraceEntryKind> | null;
  decisionKinds: ReadonlySet<DecisionKind> | null;
  purposes: ReadonlySet<RequestPurpose> | null;
  requestId?: string;
  turnId?: string;
  agentId?: string;
  content: boolean;
  signal?: AbortSignal;
}

function invalid(message: string): never {
  throw new TraceReadError("invalid_argument", message);
}

function setOf<T extends string>(name: string, value: unknown, allowed: readonly T[]): ReadonlySet<T> | null {
  if (value === undefined) return null;
  if (!Array.isArray(value)) invalid(`${name} must be an array.`);
  for (const item of value) {
    if (!allowed.includes(item as T)) invalid(`${name} has an unknown value: ${JSON.stringify(item)}.`);
  }
  return new Set(value as T[]);
}

function optionalId(name: string, value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0 || value.length > 256) {
    invalid(`${name} must be a non-empty string.`);
  }
  return value;
}

function boundedInteger(name: string, value: unknown, min: number, max: number, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    invalid(`${name} must be an integer from ${min} to ${max}.`);
  }
  return value;
}

/** Check a query and fill in its defaults. Throws `TraceReadError` with code `invalid_argument`. */
export function normalizeTraceQuery(query: TraceQuery | undefined): NormalizedTraceQuery {
  const value = (query ?? {}) as Record<string, unknown>;
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid("The query must be an object.");
  let cursor: NormalizedTraceQuery["cursor"] = null;
  if (value.cursor !== undefined) {
    const match = typeof value.cursor === "string" ? /^([fm]):(\d{1,15})$/.exec(value.cursor) : null;
    if (!match) invalid(`Not a trace cursor: ${JSON.stringify(value.cursor)}.`);
    cursor = { kind: match[1] as "f" | "m", position: Number(match[2]) };
  }
  if (value.content !== undefined && typeof value.content !== "boolean") invalid("content must be a boolean.");
  const signal = value.signal;
  if (signal !== undefined && !(signal instanceof AbortSignal)) invalid("signal must be an AbortSignal.");
  return {
    cursor,
    limit: boundedInteger("limit", value.limit, 1, MAX_TRACE_LIMIT, DEFAULT_TRACE_LIMIT),
    maxBytes: boundedInteger("maxBytes", value.maxBytes, MIN_TRACE_BYTES, MAX_TRACE_BYTES, DEFAULT_TRACE_BYTES),
    kinds: setOf("kinds", value.kinds, TRACE_ENTRY_KINDS),
    decisionKinds: setOf("decisionKinds", value.decisionKinds, DECISION_KINDS),
    purposes: setOf("purposes", value.purposes, REQUEST_PURPOSES),
    ...(value.requestId !== undefined ? { requestId: optionalId("requestId", value.requestId) } : {}),
    ...(value.turnId !== undefined ? { turnId: optionalId("turnId", value.turnId) } : {}),
    ...(value.agentId !== undefined ? { agentId: optionalId("agentId", value.agentId) } : {}),
    content: value.content === true,
    ...(signal ? { signal: signal as AbortSignal } : {}),
  };
}

function checkAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new TraceReadError("aborted", "Reading the records was cancelled.");
}

// ─── Matching ─────────────────────────────────────────────────────────────

type Unplaced =
  | { kind: "request"; request: TraceRequestSummary; content?: RequestContent }
  | { kind: "decision"; decision: DecisionRecord }
  | { kind: "token_count"; requestId: string; tokenCount: RequestTokenCount };

function matches(entry: Unplaced, query: NormalizedTraceQuery): boolean {
  if (query.kinds && !query.kinds.has(entry.kind)) return false;
  if (entry.kind === "request") {
    const request = entry.request;
    if (query.purposes && !query.purposes.has(request.purpose)) return false;
    if (query.requestId && request.requestId !== query.requestId && request.parentRequestId !== query.requestId) {
      return false;
    }
    if (query.turnId && request.turnId !== query.turnId) return false;
    if (query.agentId && request.agent?.id !== query.agentId) return false;
    return true;
  }
  if (entry.kind === "decision") {
    const decision = entry.decision;
    if (query.decisionKinds && !query.decisionKinds.has(decision.kind)) return false;
    if (query.requestId && decision.parentRequestId !== query.requestId && decision.requestId !== query.requestId) {
      return false;
    }
    if (query.turnId && decision.turnId !== query.turnId) return false;
    if (query.agentId && decision.agent?.id !== query.agentId) return false;
    return true;
  }
  // A token count names only its request.
  if (query.turnId || query.agentId) return false;
  return !query.requestId || entry.requestId === query.requestId;
}

function redactionOf(content: RequestContent | undefined): TraceRedaction | undefined {
  return content
    ? { redactions: content.redactions ?? 0, omitted: content.omitted ?? 0, truncated: content.truncated ?? 0 }
    : undefined;
}

function statusOf(content: RequestContent | undefined): TraceContentStatus {
  if (!content) return "none";
  return content.skipped ? "skipped" : "recorded";
}

/** Hashes of the content lines a record names. */
function hashesOf(content: RequestContent): string[] {
  const hashes: string[] = [];
  for (const [, part] of content.body ?? []) {
    if ("blob" in part) hashes.push(part.blob);
    else if ("items" in part) hashes.push(...part.items);
  }
  if (content.output) hashes.push(content.output);
  if (content.events) hashes.push(content.events);
  return hashes;
}

function contentView(
  content: RequestContent,
  blobs: ReadonlyMap<string, ContentBlob>,
): {
  view: TraceRequestContent;
  complete: boolean;
} {
  const usable = (hash: string) => {
    const blob = blobs.get(hash);
    return blob && blob.head === undefined ? blob : undefined;
  };
  const complete = hashesOf(content).every((hash) => usable(hash) !== undefined);
  const arrayOf = (hash: string | undefined): unknown[] | null | undefined => {
    if (hash === undefined) return undefined;
    const value = usable(hash)?.value;
    return Array.isArray(value) ? value : null;
  };
  const output = arrayOf(content.output);
  const events = arrayOf(content.events);
  return {
    complete,
    view: {
      body: rebuildBody(content, usable),
      bodyHash: content.bodyHash,
      ...(content.endpoint !== undefined ? { endpoint: content.endpoint } : {}),
      ...(content.headers !== undefined ? { headers: content.headers } : {}),
      ...(output !== undefined ? { output } : {}),
      ...(events !== undefined ? { events } : {}),
      ...(content.eventsTruncated ? { eventsTruncated: true } : {}),
    },
  };
}

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
/**
 * Page sizes are of the entries array as JSON: its brackets, and each entry
 * with the comma that separates it.
 */
const EMPTY_PAGE_BYTES = 1;

const SYMLINK_REFUSED = "The record file is a symbolic link; it is not read.";

/** What `content` adds to an entry besides its value: `,"content":`. */
const CONTENT_KEY_BYTES = Buffer.byteLength(',"content":');

// ─── Journal ──────────────────────────────────────────────────────────────

/** A page of the in-memory journal of a session that keeps no record file. */
export function readTraceJournal(
  journal: readonly JournalEntry[],
  query: NormalizedTraceQuery,
): Pick<TracePage, "entries" | "cursor" | "hasMore" | "missed"> {
  if (query.cursor && query.cursor.kind !== "m") invalid("This cursor belongs to a record file, not to this session.");
  checkAborted(query.signal);
  const after = query.cursor?.position ?? 0;
  const oldest = journal[0]?.seq;
  const missed = oldest !== undefined && oldest > after + 1 ? oldest - after - 1 : 0;
  const entries: TraceEntry[] = [];
  let bytes = EMPTY_PAGE_BYTES;
  let position = after;
  let hasMore = false;
  const pending = journal.filter((entry) => entry.seq > after);
  for (let index = 0; index < pending.length; index++) {
    const { seq, value } = pending[index]!;
    const unplaced: Unplaced =
      value.kind === "request"
        ? { kind: "request", request: value.record }
        : value.kind === "decision"
          ? { kind: "decision", decision: value.record }
          : { kind: "token_count", requestId: value.requestId, tokenCount: value.tokenCount };
    if (!matches(unplaced, query)) {
      position = seq;
      continue;
    }
    const cursor = `m:${seq}`;
    const entry: TraceEntry =
      unplaced.kind === "request"
        ? { kind: "request", cursor, request: structuredClone(unplaced.request), contentStatus: "none" }
        : unplaced.kind === "decision"
          ? { kind: "decision", cursor, decision: structuredClone(unplaced.decision) }
          : { kind: "token_count", cursor, requestId: unplaced.requestId, tokenCount: { ...unplaced.tokenCount } };
    const size = jsonBytes(entry) + 1;
    if (entries.length > 0 && bytes + size > query.maxBytes) {
      hasMore = true;
      break;
    }
    entries.push(entry);
    bytes += size;
    position = seq;
    if (entries.length >= query.limit) {
      hasMore = index + 1 < pending.length;
      break;
    }
  }
  return { entries, cursor: `m:${position}`, hasMore, ...(missed > 0 ? { missed } : {}) };
}

// ─── Record files ─────────────────────────────────────────────────────────

interface BlobIndex {
  ino: number;
  dev: number;
  scannedTo: number;
  locations: Map<string, { offset: number; length: number }>;
}

const indexes = new Map<string, BlobIndex>();
const CONTENT_PREFIX = Buffer.from('{"type":"content","hash":"');
const NEWLINE = 0x0a;

/** Call `onLine` for each complete line in `[from, to)`; returns the offset after the last one. */
async function forEachLine(
  handle: fs.FileHandle,
  from: number,
  to: number,
  signal: AbortSignal | undefined,
  onLine: (line: Buffer, offset: number, end: number) => boolean | undefined,
): Promise<{ consumed: number; partial: boolean }> {
  let position = from;
  let carry = Buffer.alloc(0);
  let carryStart = from;
  while (position < to) {
    checkAborted(signal);
    const length = Math.min(CHUNK_BYTES, to - position);
    const chunk = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(chunk, 0, length, position);
    if (bytesRead === 0) break;
    position += bytesRead;
    const data = carry.length > 0 ? Buffer.concat([carry, chunk.subarray(0, bytesRead)]) : chunk.subarray(0, bytesRead);
    let start = 0;
    let newline = data.indexOf(NEWLINE, start);
    while (newline !== -1) {
      const offset = carryStart + start;
      const stop = onLine(data.subarray(start, newline), offset, carryStart + newline + 1);
      start = newline + 1;
      if (stop) return { consumed: carryStart + start, partial: false };
      newline = data.indexOf(NEWLINE, start);
    }
    carry = Buffer.from(data.subarray(start));
    carryStart += start;
  }
  return { consumed: carryStart, partial: carry.length > 0 };
}

async function blobIndex(
  handle: fs.FileHandle,
  filePath: string,
  stat: { ino: number; dev: number; size: number },
  upTo: number,
  signal: AbortSignal | undefined,
): Promise<BlobIndex> {
  let index = indexes.get(filePath);
  if (!index || index.ino !== stat.ino || index.dev !== stat.dev || index.scannedTo > stat.size) {
    index = { ino: stat.ino, dev: stat.dev, scannedTo: 0, locations: new Map() };
  }
  indexes.delete(filePath);
  indexes.set(filePath, index);
  if (indexes.size > MAX_INDEXES) indexes.delete(indexes.keys().next().value!);
  if (index.scannedTo < upTo) {
    const target = index;
    const { consumed } = await forEachLine(handle, index.scannedTo, upTo, signal, (line, offset) => {
      if (line.length > CONTENT_PREFIX.length && line.subarray(0, CONTENT_PREFIX.length).equals(CONTENT_PREFIX)) {
        const end = line.indexOf(0x22, CONTENT_PREFIX.length);
        if (end !== -1) {
          const hash = line.subarray(CONTENT_PREFIX.length, end).toString("latin1");
          if (!target.locations.has(hash)) target.locations.set(hash, { offset, length: line.length });
        }
      }
      return undefined;
    });
    index.scannedTo = consumed;
  }
  return index;
}

async function loadBlob(
  handle: fs.FileHandle,
  location: { offset: number; length: number },
): Promise<ContentBlob | undefined> {
  const buffer = Buffer.allocUnsafe(location.length);
  const { bytesRead } = await handle.read(buffer, 0, location.length, location.offset);
  try {
    const line = JSON.parse(buffer.subarray(0, bytesRead).toString("utf8")) as Record<string, unknown>;
    if (line.type !== "content" || typeof line.hash !== "string") return undefined;
    const bytes = typeof line.bytes === "number" ? line.bytes : 0;
    if (line.truncated === true)
      return { hash: line.hash, bytes, head: typeof line.head === "string" ? line.head : "" };
    return { hash: line.hash, bytes, value: line.value };
  } catch {
    return undefined;
  }
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

/** Forget the content index of a file (it was removed or rewritten). */
export function forgetTraceIndex(filePath: string): void {
  indexes.delete(filePath);
}

/**
 * A page of a session's record file. `sessionId` must be the session the
 * file belongs to: a file whose first line names another session is refused.
 * The file is opened without following a symbolic link.
 */
export async function readTraceFile(
  filePath: string,
  sessionId: string,
  query: NormalizedTraceQuery,
): Promise<
  Pick<TracePage, "entries" | "cursor" | "hasMore" | "missing" | "skippedLines" | "incompleteTail" | "dropped">
> {
  if (query.cursor && query.cursor.kind !== "f") invalid("This cursor belongs to a session without a record file.");
  checkAborted(query.signal);
  const from = query.cursor?.position ?? 0;
  // Where `O_NOFOLLOW` is missing (Windows), the path is checked before opening, and the opened
  // file is compared with it afterwards.
  const noFollow = constants.O_NOFOLLOW;
  if (noFollow === undefined && (await fs.lstat(filePath).catch(() => undefined))?.isSymbolicLink()) {
    throw new TraceReadError("trace", SYMLINK_REFUSED);
  }
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(filePath, constants.O_RDONLY | (noFollow ?? 0));
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") {
      if (from > 0) invalid("The record file no longer exists; read it again from the start.");
      return {
        entries: [],
        cursor: "f:0",
        hasMore: false,
        missing: true,
        skippedLines: 0,
        incompleteTail: false,
        dropped: 0,
      };
    }
    if (code === "ELOOP" || code === "EMLINK") {
      throw new TraceReadError("trace", SYMLINK_REFUSED);
    }
    throw new TraceReadError("trace", `The record file cannot be read: ${(error as Error).message}`, { cause: error });
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new TraceReadError("trace", "The record file is not a regular file.");
    if (noFollow === undefined) {
      const link = await fs.lstat(filePath).catch(() => undefined);
      if (!link || link.isSymbolicLink() || link.dev !== stat.dev || link.ino !== stat.ino) {
        throw new TraceReadError("trace", SYMLINK_REFUSED);
      }
    }
    const size = stat.size;
    if (from > size) {
      forgetTraceIndex(filePath);
      invalid("The cursor is past the end of the record file; read it again from the start.");
    }
    await checkOwner(handle, sessionId);

    const entries: TraceEntry[] = [];
    const pendingContent: Array<{ entry: Extract<TraceEntry, { kind: "request" }>; content: RequestContent }> = [];
    let bytes = EMPTY_PAGE_BYTES;
    let skippedLines = 0;
    let dropped = 0;
    let cursor = from;
    let stopped = false;
    const { partial } = await forEachLine(handle, from, size, query.signal, (line, _offset, end) => {
      if (end - from > MAX_SCAN_BYTES && line.length > 0 && cursor > from) {
        // Enough read for one page; a filter that matches little continues on the next.
        stopped = true;
        return true;
      }
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(line.toString("utf8")) as Record<string, unknown>;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      } catch {
        skippedLines++;
        cursor = end;
        return undefined;
      }
      const unplaced = entryOf(parsed);
      if (parsed.type === "dropped" && typeof parsed.count === "number") dropped += parsed.count;
      if (!unplaced || !matches(unplaced, query)) {
        cursor = end;
        return undefined;
      }
      const entry = placed(unplaced, `f:${end}`);
      const entryBytes = jsonBytes(entry) + 1;
      if (entries.length > 0 && bytes + entryBytes > query.maxBytes) {
        stopped = true;
        return true;
      }
      entries.push(entry);
      bytes += entryBytes;
      cursor = end;
      if (query.content && entry.kind === "request" && unplaced.kind === "request" && unplaced.content) {
        if (!unplaced.content.skipped) pendingContent.push({ entry, content: unplaced.content });
      }
      if (entries.length >= query.limit) {
        stopped = true;
        return true;
      }
      return undefined;
    });
    // More whole lines after the cursor; a partial last line is not one yet.
    const hasMore = stopped && cursor < size;
    const incompleteTail = !stopped && partial;
    if (pendingContent.length > 0) {
      await attachContent(handle, filePath, stat, cursor, pendingContent, bytes, query);
    }
    return { entries, cursor: `f:${cursor}`, hasMore, skippedLines, incompleteTail, dropped };
  } finally {
    await handle.close();
  }
}

async function checkOwner(handle: fs.FileHandle, sessionId: string): Promise<void> {
  const head = Buffer.alloc(4096);
  const { bytesRead } = await handle.read(head, 0, head.length, 0);
  const newline = head.subarray(0, bytesRead).indexOf(NEWLINE);
  if (newline === -1) return;
  let first: Record<string, unknown> | null = null;
  try {
    first = JSON.parse(head.subarray(0, newline).toString("utf8")) as Record<string, unknown>;
  } catch {
    return;
  }
  if (first?.type === "trace_meta" && typeof first.sessionId === "string" && first.sessionId !== sessionId) {
    throw new TraceReadError("trace", "The record file belongs to another session; it is not read.");
  }
}

function entryOf(line: Record<string, unknown>): Unplaced | null {
  switch (line.type) {
    case "request": {
      if (typeof line.requestId !== "string" || !line.system || !line.tools || !line.messages) return null;
      try {
        return {
          kind: "request",
          request: summarizeRequest(line),
          ...(line.content && typeof line.content === "object" ? { content: line.content as RequestContent } : {}),
        };
      } catch {
        return null;
      }
    }
    case "decision": {
      const { type: _type, ...decision } = line;
      if (typeof decision.decisionId !== "string" || typeof decision.kind !== "string") return null;
      return { kind: "decision", decision: decision as unknown as DecisionRecord };
    }
    case "token_count": {
      const { type: _type, requestId, ...count } = line;
      if (typeof requestId !== "string" || typeof count.status !== "string") return null;
      return { kind: "token_count", requestId, tokenCount: count as unknown as RequestTokenCount };
    }
    default:
      return null;
  }
}

function placed(entry: Unplaced, cursor: string): TraceEntry {
  if (entry.kind === "request") {
    const redaction = redactionOf(entry.content);
    return {
      kind: "request",
      cursor,
      request: entry.request,
      contentStatus: statusOf(entry.content),
      ...(redaction ? { redaction } : {}),
    };
  }
  if (entry.kind === "decision") return { kind: "decision", cursor, decision: entry.decision };
  return { kind: "token_count", cursor, requestId: entry.requestId, tokenCount: entry.tokenCount };
}

/** Read the content of the page's `full` requests, within the page's byte budget. */
async function attachContent(
  handle: fs.FileHandle,
  filePath: string,
  stat: { ino: number; dev: number; size: number },
  upTo: number,
  pending: ReadonlyArray<{ entry: Extract<TraceEntry, { kind: "request" }>; content: RequestContent }>,
  bytes: number,
  query: NormalizedTraceQuery,
): Promise<void> {
  const index = await blobIndex(handle, filePath, stat, upTo, query.signal);
  let total = bytes;
  for (const { entry, content } of pending) {
    checkAborted(query.signal);
    const hashes = [...new Set(hashesOf(content))];
    const located = hashes.map((hash) => index.locations.get(hash));
    const estimate = located.reduce((sum, location) => sum + (location?.length ?? 0), 0);
    if (total + estimate > query.maxBytes) {
      entry.contentStatus = "omitted";
      continue;
    }
    const blobs = new Map<string, ContentBlob>();
    for (let i = 0; i < hashes.length; i++) {
      const location = located[i];
      if (!location) continue;
      const blob = await loadBlob(handle, location);
      // An index of a file that was replaced points elsewhere; such a line is not used.
      if (blob && blob.hash === hashes[i]) blobs.set(hashes[i]!, blob);
      else forgetTraceIndex(filePath);
    }
    const { view, complete } = contentView(content, blobs);
    const size = jsonBytes(view) + CONTENT_KEY_BYTES;
    if (total + size > query.maxBytes) {
      entry.contentStatus = "omitted";
      continue;
    }
    entry.content = view;
    if (!complete) entry.contentStatus = "incomplete";
    total += size;
  }
}
