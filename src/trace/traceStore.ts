/**
 * The request record file of a session: `<sessionId>.trace.ndjson`, next to
 * its transcript, one JSON object per line.
 *
 * - `trace_meta`: first line of a new file (format version and session id).
 * - `segments`: the segments of a system prompt or tool list, once per
 *   `part` and `hash`. Requests name the hash; system prompts and tool
 *   schemas rarely change, so each layout is written once.
 * - `content`: at `trace.level: full`, one value a request carried or
 *   produced (a system prompt, a tool list, one message, the output, the
 *   stream events), redacted, once per `hash` (see content.ts). Written
 *   before the first request that names it.
 * - `request`: one finished request (see `RequestRecord`). Its `messages`
 *   lists only the segments that differ from the previous request of the
 *   same chain (the main loop, or one sub-agent): `reused` names that
 *   request and how many leading messages are the same.
 * - `token_count`: the provider's count of a request (see
 *   `RequestTokenCount`) that settled after the request line was written.
 *   A request counted in time carries it as `tokenCount` instead.
 * - `dropped`: how many records before this line were not written because
 *   too many were waiting.
 *
 * Readers skip line types they do not know.
 *
 * Writes are batched per file and never awaited by a request; at most
 * `MAX_PENDING` records wait per file, later ones are dropped and counted.
 * A failed write drops its batch and is counted; the next write starts the
 * file's bookkeeping over, so no line names one that was lost. The file
 * name does not end in `.jsonl`, so versions that read every `*.jsonl` in
 * the directory as a transcript leave it alone.
 */

import * as fs from "node:fs/promises";
import { getTracePath, isSessionPersistenceEnabled } from "../session/storage.js";
import { appendPrivateFile } from "../utils/privateData.js";
import { debugLog } from "../utils/log.js";
import type { ContentBlob } from "./content.js";
import type { MessageTraceSegment, RequestRecord, RequestTokenCount } from "./requestTrace.js";

export const TRACE_FORMAT_VERSION = 1;
const MAX_CHAINS = 64;
/** Records waiting for one file; more are dropped and counted. */
export const MAX_PENDING = 2000;
/** Content lines one record file holds; later requests keep their summary only. */
export const MAX_CONTENT_BYTES = 128 * 1024 * 1024;
let contentBudget = MAX_CONTENT_BYTES;

/** Change the content budget of record files (tests); `undefined` restores the default. */
export function setTraceContentBudget(bytes: number | undefined): void {
  contentBudget = bytes ?? MAX_CONTENT_BYTES;
}

interface FileState {
  checked: boolean;
  written: Set<string>;
  chains: Map<string, { requestId: string; hashes: string[] }>;
  /** Bytes of the file when first opened plus content lines written since. */
  contentBytes: number;
}

type Producer = (state: FileState) => string[];

interface Queue {
  target: { cwd: string; sessionId: string };
  items: Producer[];
  dropped: number;
  running: Promise<void> | null;
}

/** Writes of one file: records lost to a full queue or a failed write. */
export interface TraceWriteStats {
  dropped: number;
  failedWrites: number;
  lastError?: string;
}

const files = new Map<string, FileState>();
const queues = new Map<string, Queue>();
const stats = new Map<string, TraceWriteStats>();

const keyOf = (target: { cwd: string; sessionId: string }) => `${target.cwd}\u0000${target.sessionId}`;

function chainOf(record: RequestRecord): string {
  return record.agent ? `${record.purpose}:${record.agent.id}` : record.purpose;
}

function metaLine(state: FileState, sessionId: string): string[] {
  if (state.checked) return [];
  state.checked = true;
  return [JSON.stringify({ type: "trace_meta", version: TRACE_FORMAT_VERSION, sessionId })];
}

function contentLines(state: FileState, record: RequestRecord, blobs: readonly ContentBlob[]): string[] {
  if (!record.content) return [];
  const lines: string[] = [];
  const fresh = blobs.filter((blob) => !state.written.has(`content:${blob.hash}`));
  const serialized = fresh.map((blob) =>
    JSON.stringify({
      type: "content",
      hash: blob.hash,
      bytes: blob.bytes,
      ...(blob.head !== undefined ? { truncated: true, head: blob.head } : { value: blob.value }),
    }),
  );
  const size = serialized.reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0);
  if (state.contentBytes + size > contentBudget) {
    record.content = { ...record.content, skipped: "budget" };
    return lines;
  }
  state.contentBytes += size;
  for (const blob of fresh) state.written.add(`content:${blob.hash}`);
  lines.push(...serialized);
  return lines;
}

function linesFor(
  state: FileState,
  original: RequestRecord,
  sessionId: string,
  blobs: readonly ContentBlob[] = [],
): string[] {
  const lines: string[] = metaLine(state, sessionId);
  const record: RequestRecord = { ...original };
  lines.push(...contentLines(state, record, blobs));
  const { system, tools, messages, ...rest } = record;
  for (const [part, value] of [
    ["system", system],
    ["tools", tools],
  ] as const) {
    const key = `${part}:${value.hash}`;
    if (!value.hash || state.written.has(key)) continue;
    state.written.add(key);
    lines.push(JSON.stringify({ type: "segments", part, hash: value.hash, segments: value.segments }));
  }

  const chain = chainOf(record);
  const hashes = messages.segments.map((segment) => segment.hash);
  const previous = state.chains.get(chain);
  let reused = 0;
  if (previous) {
    while (reused < hashes.length && reused < previous.hashes.length && hashes[reused] === previous.hashes[reused]) {
      reused++;
    }
  }
  state.chains.delete(chain);
  state.chains.set(chain, { requestId: record.requestId, hashes });
  if (state.chains.size > MAX_CHAINS) state.chains.delete(state.chains.keys().next().value!);

  const { segments: _systemSegments, ...systemSummary } = system;
  const { segments: _toolSegments, ...toolsSummary } = tools;
  const newSegments: MessageTraceSegment[] = messages.segments.slice(reused);
  lines.push(
    JSON.stringify({
      type: "request",
      ...rest,
      system: systemSummary,
      tools: toolsSummary,
      messages: {
        ...messages,
        ...(reused > 0 && previous ? { reused: { requestId: previous.requestId, count: reused } } : {}),
        segments: newSegments,
      },
    }),
  );
  return lines;
}

/** Queue `record` (and, at `full`, its content lines) for the session's file. Does nothing while persistence is off. */
export function appendRequestRecord(
  target: { cwd: string; sessionId: string },
  record: RequestRecord,
  blobs?: readonly ContentBlob[],
): void {
  enqueue(target, (state) => linesFor(state, record, target.sessionId, blobs));
}

/** Queue the token count of a request already written to the session's file. */
export function appendTokenCount(
  target: { cwd: string; sessionId: string },
  requestId: string,
  count: RequestTokenCount,
): void {
  enqueue(target, () => [JSON.stringify({ type: "token_count", requestId, ...count })]);
}

/** Queue one line of another type for the session's file. */
export function appendTraceLine(target: { cwd: string; sessionId: string }, line: () => object): void {
  enqueue(target, (state) => [...metaLine(state, target.sessionId), JSON.stringify(line())]);
}

function statsOf(key: string): TraceWriteStats {
  let value = stats.get(key);
  if (!value) {
    value = { dropped: 0, failedWrites: 0 };
    stats.set(key, value);
  }
  return value;
}

function enqueue(target: { cwd: string; sessionId: string }, producer: Producer): void {
  if (!isSessionPersistenceEnabled()) return;
  const key = keyOf(target);
  let queue = queues.get(key);
  if (!queue) {
    queue = { target, items: [], dropped: 0, running: null };
    queues.set(key, queue);
  }
  if (queue.items.length >= MAX_PENDING) {
    queue.dropped++;
    statsOf(key).dropped++;
    return;
  }
  queue.items.push(producer);
  if (!queue.running) queue.running = drain(key, queue);
}

async function drain(key: string, queue: Queue): Promise<void> {
  // Let the records of the same tick join one write.
  await Promise.resolve();
  while (queue.items.length > 0) {
    const batch = queue.items.splice(0);
    const dropped = queue.dropped;
    queue.dropped = 0;
    let filePath: string | null = null;
    try {
      filePath = await getTracePath(queue.target.cwd, queue.target.sessionId);
      let state = files.get(filePath);
      if (!state) {
        const size = await fs.stat(filePath).then(
          (stat) => stat.size,
          () => -1,
        );
        state = { checked: size >= 0, written: new Set(), chains: new Map(), contentBytes: Math.max(0, size) };
        files.set(filePath, state);
      }
      const lines: string[] = [];
      for (const producer of batch) {
        try {
          lines.push(...producer(state));
        } catch (error) {
          debugLog("requestTrace", "line_failed", { message: error instanceof Error ? error.message : String(error) });
        }
      }
      if (dropped > 0) lines.push(JSON.stringify({ type: "dropped", count: dropped }));
      if (lines.length > 0) await appendPrivateFile(filePath, `${lines.join("\n")}\n`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const record = statsOf(key);
      record.failedWrites++;
      record.dropped += batch.length;
      record.lastError = message;
      // What this batch wrote down as written is not in the file.
      if (filePath) files.delete(filePath);
      debugLog("requestTrace", "write_failed", { message });
    }
  }
  queue.running = null;
  if (queue.items.length === 0 && queues.get(key) === queue) queues.delete(key);
}

/** Wait for queued records to reach their files. */
export async function flushRequestTraces(): Promise<void> {
  while (true) {
    const running = [...queues.values()].map((queue) => queue.running).filter((value) => value !== null);
    if (running.length === 0) return;
    await Promise.all(running);
  }
}

/** Records of a session that were not written (queue full or write failed). */
export function traceWriteStats(target: { cwd: string; sessionId: string }): TraceWriteStats {
  const value = stats.get(keyOf(target));
  return value ? { ...value } : { dropped: 0, failedWrites: 0 };
}
