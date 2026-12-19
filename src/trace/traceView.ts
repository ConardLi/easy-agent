/**
 * What readers of a session's records get: the shapes `getTrace()`, the
 * trace events, and RPC `session/trace` return. Every value is a copy; none
 * shares an object with the records the runtime keeps.
 */

import type { DecisionKind, DecisionRecord } from "./decisionTypes.js";
import type { RequestPurpose, RequestRecord, RequestTokenCount, TraceLevel } from "./requestTrace.js";

/** A request record without its segment lists: sizes, counts, hashes, the outcome. */
export interface TraceRequestSummary extends Omit<RequestRecord, "system" | "tools" | "messages" | "content"> {
  system: { bytes: number; tokens: number; hash: string };
  tools: { bytes: number; tokens: number; hash: string; count: number };
  messages: {
    bytes: number;
    tokens: number;
    hash: string;
    count: number;
    bySource: RequestRecord["messages"]["bySource"];
  };
}

/**
 * What a record says about the request's content (`trace.level: full`):
 * - `none`: not kept (the request was recorded at `summary`, or the session keeps no record file);
 * - `skipped`: the record file's content budget was spent;
 * - `recorded`: kept in full;
 * - `incomplete`: a content line it names is missing (a write failed) or was cut, so the body does not rebuild;
 * - `omitted`: kept, but left out of this page because it is larger than the page's `maxBytes`.
 */
export type TraceContentStatus = "none" | "skipped" | "recorded" | "incomplete" | "omitted";

/** The request's content, read back from the record file. */
export interface TraceRequestContent {
  /** The body as sent, after redaction; null when it does not rebuild (`incomplete`). */
  body: Record<string, unknown> | null;
  /** First 16 hex digits of the SHA-256 of the body text sent (before redaction). */
  bodyHash: string;
  endpoint?: string;
  headers?: Record<string, string>;
  /** The model's output as content blocks; null when its content line is missing or cut. */
  output?: unknown[] | null;
  /** The raw stream events of the last attempt; null when their content line is missing or cut. */
  events?: unknown[] | null;
  eventsTruncated?: boolean;
}

/** How much of a request's content was redacted, left out, or cut before it was written. */
export interface TraceRedaction {
  redactions: number;
  omitted: number;
  truncated: number;
}

export type TraceEntry =
  | {
      kind: "request";
      /** Read from here to get the records after this one. */
      cursor: string;
      request: TraceRequestSummary;
      contentStatus: TraceContentStatus;
      redaction?: TraceRedaction;
      /** With `content: true`, for `recorded` and `incomplete` content. */
      content?: TraceRequestContent;
    }
  | { kind: "decision"; cursor: string; decision: DecisionRecord }
  | {
      /** The provider's count of a request whose record was written before the count settled. */
      kind: "token_count";
      cursor: string;
      requestId: string;
      tokenCount: RequestTokenCount;
    };

export type TraceEntryKind = TraceEntry["kind"];

export const TRACE_ENTRY_KINDS = ["request", "decision", "token_count"] as const satisfies readonly TraceEntryKind[];

export const REQUEST_PURPOSES = [
  "main",
  "subagent",
  "classifier",
  "webFetch",
  "webSearch",
  "compaction",
  "title",
] as const satisfies readonly RequestPurpose[];

export interface TraceQuery {
  /** `cursor` of a previous page or entry; records after it are returned. Omit to start at the first record. */
  cursor?: string;
  /** Entries per page: 1 to 500, default 100. */
  limit?: number;
  /** Bytes of the page's entries as JSON: 1 KiB to 8 MiB, default 1 MiB. A page always holds at least one entry. */
  maxBytes?: number;
  kinds?: readonly TraceEntryKind[];
  decisionKinds?: readonly DecisionKind[];
  purposes?: readonly RequestPurpose[];
  /** A request and what it led to: the request, the requests and decisions naming it as their parent, its token count. */
  requestId?: string;
  turnId?: string;
  /** Records of one sub-agent. */
  agentId?: string;
  /** Read back the content of `full` requests. */
  content?: boolean;
  signal?: AbortSignal;
}

export interface TracePage {
  sessionId: string;
  /** `file`: the session's record file; `memory`: the latest records of a session that keeps no file. */
  source: "file" | "memory";
  entries: TraceEntry[];
  /** Pass as `cursor` to read on; also when `hasMore` is false, to pick up records added later. */
  cursor: string;
  /** More records were there when this page was read. */
  hasMore: boolean;
  /** The session's `trace.level`, for a session open in this runtime. */
  level?: TraceLevel;
  /** The record file does not exist: nothing was recorded, or it was removed. */
  missing?: boolean;
  /** Lines in this page's range that are not valid records, skipped. */
  skippedLines: number;
  /** The file ends in a line still being written or cut short; it is read once it is complete. */
  incompleteTail: boolean;
  /** Records the writer could not write in this page's range (too many were waiting). */
  dropped: number;
  /** For a session open in this runtime: records it could not write since it opened. */
  writeErrors?: { dropped: number; failedWrites: number; lastError?: string };
  /** `memory`: records that were dropped from memory before they were read. */
  missed?: number;
}

export type TraceEventBody =
  | { type: "request_started"; request: RequestStartedInfo }
  | { type: "request_completed"; request: TraceRequestSummary }
  | { type: "decision"; decision: DecisionRecord };

export type TraceEvent = TraceEventBody & { sessionId: string };

/** A request about to go out: its identity, not its content. */
export interface RequestStartedInfo {
  requestId: string;
  purpose: RequestPurpose;
  parentRequestId?: string;
  turnId?: string;
  agent?: { id: string; type: string };
  role?: RequestRecord["role"];
  protocol: string;
  model: string;
  startedAt: string;
}

/** The summary of a record. Copies nothing that the record shares. */
export function summarizeRequest(record: RequestRecord | Record<string, unknown>): TraceRequestSummary {
  const {
    system,
    tools,
    messages,
    content: _content,
    type: _type,
    ...rest
  } = record as RequestRecord & {
    type?: string;
  };
  return structuredClone({
    ...rest,
    system: { bytes: system.bytes, tokens: system.tokens, hash: system.hash },
    tools: { bytes: tools.bytes, tokens: tools.tokens, hash: tools.hash, count: tools.count },
    messages: {
      bytes: messages.bytes,
      tokens: messages.tokens,
      hash: messages.hash,
      count: messages.count,
      bySource: messages.bySource,
    },
  }) as TraceRequestSummary;
}
