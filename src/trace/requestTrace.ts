/**
 * Request records: what each model request carried, measured where it is sent.
 *
 * The provider layer opens a `RequestTrace` for every request (the main loop,
 * sub-agents, the Auto Mode classifier, WebFetch and WebSearch, compaction)
 * and hands it the request as it goes out: after prompt-cache markers and,
 * for Anthropic, exactly the body the SDK sends. The record lists each part
 * of the request — system prompt sections, tool schemas, messages by source —
 * with its component, size, estimated tokens, and hash, never the text. The
 * result adds the stop reason, the usage the provider reported, timing, and
 * retries.
 *
 * Main-loop requests to a provider with a token-counting endpoint are also
 * counted: the provider measures the system prompt, the tools, and the
 * messages of the request as sent (`tokenCount`). Counting runs beside the
 * request and never delays or fails it; a count that settles after the
 * request finished is added to the record then.
 *
 * The latest record of each session stays in memory. A session that saves a
 * transcript also appends records to a file next to it (see traceStore.ts)
 * unless the Agent's `trace.level` is `off`. At `full` the record also keeps
 * the body sent, the model's output, and the raw stream events, redacted
 * (see content.ts and redact.ts); that work runs when the request finishes,
 * never before it is sent.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import type { MessageParam } from "@anthropic-ai/sdk/resources/messages.js";
import { harnessSetting } from "../harness/active.js";
import {
  hasMixedSources,
  markedMessageSource,
  messageParts,
  messageSourceOf,
  type MessageSource,
} from "../core/messageSources.js";
import { defineSessionState } from "../state/sessionScope.js";
import type { Usage } from "../types/message.js";
import { debugLog } from "../utils/log.js";
import { distributeTokens, estimateJsonTokens, estimateMessageTokens, estimateTextTokens } from "../utils/tokens.js";
import { type RenderedContent, renderCapture, RequestNotSent } from "./requestRender.js";
import { emitRequestAfter, emitRequestBefore } from "../hooks/lifecycle.js";
import { appendRequestRecord, appendTokenCount } from "./traceStore.js";
import { buildRequestContent, type ContentBlob, EventCapture, type RequestContent } from "./content.js";
import { redactEndpoint, redactHeaders } from "./redact.js";
import { addToJournal, type JournalState, publishTraceEvent, sessionJournal } from "./journal.js";
import { summarizeRequest } from "./traceView.js";

export type RequestPurpose = "main" | "subagent" | "classifier" | "webFetch" | "webSearch" | "compaction" | "title";

/**
 * The model role a request beside the main loop was made for, and where its
 * model came from: `harness:<Agent>`, `<layer>:modelRoles.<role>` for a
 * settings file, `environment:<NAME>`, or, with no role set, `session` (the
 * session's model) or `main` (the Agent's main model).
 */
export interface RequestRole {
  name: "classifier" | "compaction" | "webFetch" | "background";
  source: string;
}

/** What the caller knows about a request: why it is made, and by which sub-agent. */
export interface RequestTraceContext {
  purpose: RequestPurpose;
  /** Set by callers that link later requests to this one; generated otherwise. */
  requestId?: string;
  agent?: { id: string; type: string };
  turnId?: string;
  /** For a request beside the main loop: its model role and where the model came from. */
  role?: RequestRole;
  /** The conversation a main-loop request was made from; kept in memory with the latest record, never written. */
  conversation?: readonly MessageParam[];
}

export interface TraceSegment {
  /** Component id, such as `prompt_section:environment`, `tool:Read`, or `message:tool_result`. */
  component: string;
  /** UTF-8 bytes: of the text for system prompt sections, of the JSON for tools and messages. */
  bytes: number;
  /** Estimated from the size. */
  tokens: number;
  /** First 16 hex digits of the SHA-256 of what `bytes` measures. */
  hash: string;
}

export interface MessageTraceSegment extends TraceSegment {
  index: number;
  role: MessageParam["role"];
  source: MessageSource;
  /**
   * For a message with more than one source (the deferred tool list in front
   * of the first prompt, a hook's context before what the user typed): the
   * message split by source, in order. `hash` is of the part's content (see
   * `MessagePart`); the bytes add up to the message's, the JSON around the
   * content counted with the first part of the message's own source.
   */
  parts?: Array<{ source: MessageSource; bytes: number; tokens: number; hash: string }>;
}

export interface TracePart<S extends TraceSegment> {
  /** UTF-8 bytes of the part's JSON in the request. */
  bytes: number;
  /** Sum of the segments' estimates. */
  tokens: number;
  /** Of the part's JSON; for messages, of the message hashes in order. */
  hash: string;
  segments: S[];
}

export interface RequestParamsRecord {
  maxTokens: number;
  /** The thinking or reasoning setting the request carries, as sent. */
  thinking?: unknown;
  effort?: string;
  betas: string[];
  toolChoice?: string;
  toolSearch: boolean;
  promptCaching: boolean;
  /** `cache_control` markers in the request. */
  cacheMarkers: number;
  promptCacheKey: boolean;
}

export interface RequestRetry {
  attempt: number;
  category: string;
  delayMs: number;
}

export interface RequestResult {
  stopReason: string;
  usage: Usage;
  durationMs: number;
  /** From sending the request to the provider's first event; absent for single-shot requests. */
  firstEventMs?: number;
  attempts: number;
  retries: RequestRetry[];
  /** Set when the request failed; the category the error handling assigned. */
  error?: string;
}

/**
 * The provider's count of a request's input tokens by part. `counted` parts
 * add up to `total`, the count of the whole request. `unsupported`: the
 * endpoint has no counting (or refuses it for this model), and is not asked
 * again; `failed`: this count did not succeed. Absent when the request was not
 * counted (another purpose, a protocol or endpoint without counting, or
 * records off).
 */
export type RequestTokenCount =
  | { status: "counted"; system: number; tools: number; messages: number; total: number }
  | { status: "unsupported" | "failed" };

export interface RequestRecord {
  requestId: string;
  purpose: RequestPurpose;
  role?: RequestRole;
  parentRequestId?: string;
  sessionId?: string;
  turnId?: string;
  agent?: { id: string; type: string };
  startedAt: string;
  protocol: string;
  model: { requested?: string; sent: string };
  params: RequestParamsRecord;
  /** For protocols translated from the Anthropic shape: bytes of the body actually sent. The parts are measured before translation. */
  wireBytes?: number;
  /** For the Anthropic protocol: bytes of the body sent, the envelope and the three parts. */
  bodyBytes?: number;
  /** Bytes of the body outside the system, tools, and messages values: the model, parameters, and keys. */
  envelopeBytes?: number;
  /** Token figures of segments are estimates; the result's usage is the provider's. */
  estimated: true;
  system: TracePart<TraceSegment>;
  tools: TracePart<TraceSegment> & { count: number };
  messages: TracePart<MessageTraceSegment> & {
    count: number;
    bySource: Partial<Record<MessageSource, { count: number; bytes: number; tokens: number }>>;
  };
  result?: RequestResult;
  tokenCount?: RequestTokenCount;
  /** At `trace.level: full`: the body sent, the output, and the stream events, by reference to content lines. */
  content?: RequestContent;
}

/** The request as it goes out; the shape is the Anthropic Messages body. */
export interface SentRequest {
  protocol: string;
  model: string;
  /** The system prompt text the caller passed, before cache markers split it into blocks. */
  systemText?: string;
  /** The `system` field sent. */
  system?: unknown;
  tools?: readonly object[];
  messages: readonly MessageParam[];
  /** The conversation the caller passed, to find each sent message's source. */
  sourceMessages: readonly MessageParam[];
  params: RequestParamsRecord;
  wireBytes?: number;
  /** For the Anthropic protocol: the body sent, of which `system`, `tools`, and `messages` are the fields above. */
  body?: object;
  /**
   * For translated protocols: the body actually sent, its endpoint, and its
   * headers. Read only at `trace.level: full`.
   */
  wire?: { body: object; endpoint?: string; headers?: Readonly<Record<string, string>> };
  /** Request headers the Anthropic client adds to the profile's; read only at `full`. */
  headers?: Readonly<Record<string, string>>;
  /** Credential values to redact from a `full` record, such as the profile's API key; called only at `full`. */
  secrets?: () => readonly string[];
  /** Headers the profile adds, which a `full` record keeps by name only. */
  profileHeaders?: Readonly<Record<string, string>>;
}

export type TraceLevel = "off" | "summary" | "full";

/** Where a session's records go. Set by the session when it opens. */
export interface TraceSink {
  cwd: string;
  sessionId: () => string;
  /** False when the session keeps no transcript; records then stay in memory. */
  persist: boolean;
  turnId: () => string | null;
}

interface TraceState {
  sink: TraceSink | null;
  latest: RequestRecord | null;
  latestByPurpose: Map<RequestPurpose, RequestRecord>;
}

const traceState = defineSessionState<TraceState>("requestTrace", () => ({
  sink: null,
  latest: null,
  latestByPurpose: new Map(),
}));

/** Bind the active session scope's records to a session; null unbinds. */
export function configureRequestTrace(sink: TraceSink | null): void {
  traceState().sink = sink;
}

/** Where the active session scope's records go; null outside a session. */
export function currentTraceSink(): TraceSink | null {
  return traceState().sink;
}

/** The latest finished request of the active session, or of one purpose. */
export function getLatestRequestRecord(purpose?: RequestPurpose): RequestRecord | null {
  const state = traceState();
  return (purpose ? state.latestByPurpose.get(purpose) : state.latest) ?? null;
}

const conversations = new WeakMap<RequestRecord, readonly MessageParam[]>();
/** Finished records whose token count has not settled yet. */
const pendingCounts = new WeakMap<RequestRecord, Promise<void>>();

/**
 * Wait up to `timeoutMs` for the token count of `record` to settle. Returns
 * at once when the record has no count running.
 */
export async function settleTokenCount(record: RequestRecord, timeoutMs: number): Promise<void> {
  const pending = pendingCounts.get(record);
  if (!pending) return;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    pending,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
      timer.unref?.();
    }),
  ]);
  clearTimeout(timer);
}

/** The latest main-loop request of the active session with the conversation it was made from. */
export function getLatestMainRequest(): { record: RequestRecord; conversation: readonly MessageParam[] } | null {
  const record = traceState().latestByPurpose.get("main");
  const conversation = record && conversations.get(record);
  return record && conversation ? { record, conversation } : null;
}

/** `trace.level` of the running Agent. */
export function traceLevel(): TraceLevel {
  const level = harnessSetting<string>("trace.level");
  return level === "off" || level === "full" ? level : "summary";
}

// ─── Request frames ─────────────────────────────────────────────────────

interface RequestFrame {
  requestId?: string;
  turnId?: string;
  /** The sub-agent doing the work, when one does. */
  agent?: { id: string; type: string };
}

const frames = new AsyncLocalStorage<RequestFrame>();

/**
 * Run `fn` as work caused by request `requestId`: requests it makes (the
 * classifier judging a tool call, a sub-agent the tool starts) name that
 * request as their parent.
 */
export function runInRequestFrame<T>(frame: RequestFrame, fn: () => T): T {
  return frames.run(frame, fn);
}

/** The frame of the current work: the request that caused it, its turn, and its sub-agent. */
export function currentRequestFrame(): Readonly<RequestFrame> | undefined {
  return frames.getStore();
}

// ─── System prompt layouts ─────────────────────────────────────────────

const MAX_LAYOUTS = 16;
const layouts = new Map<string, ReadonlyArray<{ component: string; text: string }>>();

/**
 * Say which component each part of a system prompt comes from. `parts` must
 * join to `text`. A request whose system prompt was described gets one
 * segment per part, others one segment for the whole prompt.
 */
export function describeSystemPrompt(text: string, parts: ReadonlyArray<{ component: string; text: string }>): void {
  if (parts.map((part) => part.text).join("") !== text) return;
  layouts.delete(text);
  layouts.set(
    text,
    parts.map((part) => ({ component: part.component, text: part.text })),
  );
  if (layouts.size > MAX_LAYOUTS) layouts.delete(layouts.keys().next().value!);
}

/** Component of a system prompt nobody described: the feature that made the single-shot request. */
function undescribedSystem(purpose: RequestPurpose): string {
  return purpose === "main" || purpose === "subagent" ? "prompt:unattributed" : `prompt:${purpose}`;
}

// ─── Measuring ──────────────────────────────────────────────────────────

const digest = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 16);

interface Measured {
  bytes: number;
  hash: string;
  tokens: number;
  marked: boolean;
}

/** Sent objects are not changed after they are sent, so each is measured once. */
const measured = new WeakMap<object, Measured>();

function measureJson(value: object, tokensOf: (json: string) => number): Measured {
  const cached = measured.get(value);
  if (cached) return cached;
  const json = JSON.stringify(value);
  const result = {
    bytes: Buffer.byteLength(json),
    hash: digest(json),
    tokens: tokensOf(json),
    marked: json.includes('"cache_control"'),
  };
  measured.set(value, result);
  return result;
}

function partOf<S extends TraceSegment>(json: string | undefined, segments: S[]): TracePart<S> {
  return {
    bytes: json === undefined ? 0 : Buffer.byteLength(json),
    tokens: segments.reduce((sum, segment) => sum + segment.tokens, 0),
    hash: json === undefined ? "" : digest(json),
    segments,
  };
}

function measureSystem(sent: SentRequest, purpose: RequestPurpose): TracePart<TraceSegment> {
  if (sent.system === undefined) return partOf(undefined, []);
  const json = JSON.stringify(sent.system);
  const text = sent.systemText ?? (typeof sent.system === "string" ? sent.system : json);
  const parts = layouts.get(text) ?? [{ component: undescribedSystem(purpose), text }];
  return partOf(
    json,
    parts.map((part) => ({
      component: part.component,
      bytes: Buffer.byteLength(part.text),
      tokens: estimateTextTokens(part.text),
      hash: digest(part.text),
    })),
  );
}

function measureTools(tools: readonly object[] | undefined): RequestRecord["tools"] {
  if (!tools || tools.length === 0) return { ...partOf(undefined, []), count: 0 };
  const segments = tools.map((tool) => {
    const { bytes, hash, tokens } = measureJson(tool, estimateJsonTokens);
    const name = (tool as { name?: unknown }).name;
    // The `tool:` component ids of src/harness/components.ts, which this layer does not import.
    return { component: `tool:${typeof name === "string" ? name : "unnamed"}`, bytes, tokens, hash };
  });
  return { ...partOf(JSON.stringify(tools), segments), count: tools.length };
}

/**
 * Pair each sent message with the caller's message it was made from. Sending
 * drops thinking-only assistant messages and copies the ones it changes, so
 * walk both lists in order and match by role where the objects differ.
 */
function originalsOf(sent: readonly MessageParam[], original: readonly MessageParam[]): MessageParam[] {
  let next = 0;
  return sent.map((message) => {
    let index = original.indexOf(message, next);
    if (index === -1) {
      // A message made for this request alone, such as the deferred tool list.
      if (markedMessageSource(message)) return message;
      index = next;
      while (index < original.length && original[index]!.role !== message.role) index++;
    }
    const source = original[index];
    if (!source) return message;
    next = index + 1;
    return source;
  });
}

type MessageSplit = NonNullable<MessageTraceSegment["parts"]>;
/** Splits of sent messages with more than one source; a copy made for one request is split once. */
const splits = new WeakMap<object, MessageSplit | null>();

/** `message` split by source, or null when one source covers it all. */
function splitMessage(
  message: MessageParam,
  original: MessageParam,
  bytes: number,
  tokens: number,
): MessageSplit | null {
  if (!hasMixedSources(message, original)) return null;
  const cached = splits.get(message);
  if (cached !== undefined) return cached;
  const parts = messageParts(message, original);
  let split: MessageSplit | null = null;
  if (new Set(parts.map((part) => part.source)).size > 1) {
    const sizes = parts.map((part) => Buffer.byteLength(part.content));
    const own = messageSourceOf(original);
    const framed = Math.max(
      0,
      parts.findIndex((part) => part.source === own),
    );
    sizes[framed]! += bytes - sizes.reduce((sum, size) => sum + size, 0);
    const shares = distributeTokens(tokens, sizes);
    split = parts.map((part, index) => ({
      source: part.source,
      bytes: sizes[index]!,
      tokens: shares[index]!,
      hash: digest(part.content),
    }));
  }
  splits.set(message, split);
  return split;
}

/**
 * Measure one message as a request record does: `original` is the message of
 * the conversation it was made from, which carries its source.
 */
export function measureMessage(
  message: MessageParam,
  index: number,
  original: MessageParam = message,
): { segment: MessageTraceSegment; marked: boolean } {
  const { bytes, hash, tokens, marked } = measureJson(message, () => estimateMessageTokens(message));
  const source = messageSourceOf(original);
  const parts = splitMessage(message, original, bytes, tokens);
  return {
    segment: {
      index,
      role: message.role,
      source,
      component: `message:${source}`,
      bytes,
      tokens,
      hash,
      ...(parts ? { parts } : {}),
    },
    marked,
  };
}

function measureMessages(sent: SentRequest): { part: RequestRecord["messages"]; markers: number } {
  const originals = originalsOf(sent.messages, sent.sourceMessages);
  let markers = 0;
  const bySource: RequestRecord["messages"]["bySource"] = {};
  const count = (source: MessageSource, bytes: number, tokens: number) => {
    const total = (bySource[source] ??= { count: 0, bytes: 0, tokens: 0 });
    total.count++;
    total.bytes += bytes;
    total.tokens += tokens;
  };
  const segments = sent.messages.map((message, index): MessageTraceSegment => {
    const { segment, marked } = measureMessage(message, index, originals[index]);
    if (marked) markers++;
    if (segment.parts) for (const part of segment.parts) count(part.source, part.bytes, part.tokens);
    else count(segment.source, segment.bytes, segment.tokens);
    return segment;
  });
  const bytes = segments.reduce((sum, segment) => sum + segment.bytes, 0) + Math.max(0, segments.length - 1) + 2;
  return {
    part: {
      bytes,
      tokens: segments.reduce((sum, segment) => sum + segment.tokens, 0),
      hash: digest(segments.map((segment) => segment.hash).join("")),
      segments,
      count: segments.length,
      bySource,
    },
    markers,
  };
}

/**
 * Bytes of the JSON body and of its envelope, without serializing the parts
 * again: the body is the envelope's fields plus `"key":value` for each part.
 */
function bodySize(
  body: object,
  parts: ReadonlyArray<readonly [key: string, bytes: number | undefined]>,
): { bodyBytes: number; envelopeBytes: number } {
  const envelope: Record<string, unknown> = { ...body };
  for (const [key] of parts) delete envelope[key];
  let entries = Object.values(envelope).filter((value) => value !== undefined && typeof value !== "function").length;
  let bodyBytes = Buffer.byteLength(JSON.stringify(envelope));
  let valueBytes = 0;
  for (const [key, bytes] of parts) {
    if (bytes === undefined) continue;
    bodyBytes += (entries > 0 ? 1 : 0) + Buffer.byteLength(JSON.stringify(key)) + 1 + bytes;
    valueBytes += bytes;
    entries++;
  }
  return { bodyBytes, envelopeBytes: bodyBytes - valueBytes };
}

function countMarkers(value: unknown): number {
  if (!Array.isArray(value)) return 0;
  return value.filter((item) => item && typeof item === "object" && "cache_control" in item).length;
}

/** The text of each component of a request, for comparing two renderings. Cache markers are left out. */
function renderedContents(sent: SentRequest, purpose: RequestPurpose): RenderedContent[] {
  const contents: RenderedContent[] = [];
  if (sent.system !== undefined) {
    const text = sent.systemText ?? (typeof sent.system === "string" ? sent.system : JSON.stringify(sent.system));
    for (const part of layouts.get(text) ?? [{ component: undescribedSystem(purpose), text }]) {
      contents.push({ component: part.component, part: "system", text: part.text });
    }
  }
  for (const tool of sent.tools ?? []) {
    const { cache_control: _marker, ...rest } = tool as { cache_control?: unknown; name?: unknown };
    const name = typeof rest.name === "string" ? rest.name : "unnamed";
    contents.push({ component: `tool:${name}`, part: "tools", text: JSON.stringify(rest) });
  }
  const originals = originalsOf(sent.messages, sent.sourceMessages);
  sent.messages.forEach((message, index) => {
    for (const part of messageParts(message, originals[index])) {
      contents.push({ component: `message:${part.source}`, part: "messages", text: part.content });
    }
  });
  return contents;
}

// ─── The handle ─────────────────────────────────────────────────────────

/**
 * One request's record. Never throws, except `sent` while requests are
 * rendered: a failure to measure drops the record and leaves the request
 * alone.
 */
export class RequestTrace {
  readonly requestId: string;
  readonly #context: RequestTraceContext;
  readonly #requestedModel: string | undefined;
  readonly #state: TraceState;
  readonly #sink: { cwd: string; sessionId: string } | null;
  readonly #parentRequestId: string | undefined;
  readonly #turnId: string | undefined;
  readonly #startedAt = new Date();
  readonly #started = performance.now();
  #sentAt: number | undefined;
  #firstEventMs: number | undefined;
  #attempts = 0;
  readonly #retries: RequestRetry[] = [];
  #record: Omit<RequestRecord, "result"> | null = null;
  #done = false;
  #finished: RequestRecord | null = null;
  #count: Promise<RequestTokenCount> | null = null;
  #tokenCount: RequestTokenCount | undefined;
  /** At `full`: the first attempt as sent, and the stream events of the last attempt. */
  readonly #full: boolean;
  #sentRequest: SentRequest | null = null;
  #events: EventCapture | null = null;
  /** The session's journal, while records are kept (`trace.level` is not `off`). */
  readonly #journal: JournalState | null;

  constructor(context: RequestTraceContext | undefined, requestedModel: string | undefined) {
    const frame = frames.getStore();
    const base = context ?? { purpose: "main" };
    // A request a sub-agent's work makes (compaction, the classifier, WebFetch) names that sub-agent too.
    this.#context = !base.agent && frame?.agent ? { ...base, agent: { ...frame.agent } } : base;
    this.requestId = this.#context.requestId ?? randomUUID();
    this.#requestedModel = requestedModel;
    this.#state = traceState();
    const sink = this.#state.sink;
    this.#parentRequestId = frame?.requestId;
    this.#turnId = this.#context.turnId ?? frame?.turnId ?? sink?.turnId() ?? undefined;
    let file: { cwd: string; sessionId: string } | null = null;
    let level: TraceLevel = "summary";
    try {
      level = traceLevel();
      if (sink?.persist && level !== "off") file = { cwd: sink.cwd, sessionId: sink.sessionId() };
    } catch {
      file = null;
    }
    this.#sink = file;
    // Content is kept only where it is written: in the session's record file.
    this.#full = level === "full" && file !== null;
    let journal: JournalState | null = null;
    try {
      if (level !== "off") journal = sessionJournal();
    } catch {
      journal = null;
    }
    this.#journal = journal;
  }

  /**
   * The request goes out. The first attempt is measured; later ones are
   * counted. While requests are rendered (see requestRender.ts), hands the
   * request to the capture and throws `RequestNotSent` instead, so the caller
   * never sends it.
   */
  sent(request: SentRequest): void {
    this.#attempts++;
    this.#sentAt = performance.now();
    const capture = renderCapture();
    if (capture) {
      this.#measure(request);
      if (this.#record) {
        capture({
          purpose: this.#context.purpose,
          record: this.#record,
          contents: renderedContents(request, this.#context.purpose),
        });
      }
      throw new RequestNotSent();
    }
    this.#measure(request);
    if (this.#attempts === 1) this.#publishStarted();
    if (this.#full) {
      this.#sentRequest ??= request;
      // Each attempt streams anew; the record keeps the events of the last one.
      this.#events = new EventCapture();
    }
    emitRequestBefore(this.requestId, this.#attempts, this.#context, request);
  }

  #publishStarted(): void {
    const record = this.#record;
    if (!this.#journal || !record) return;
    publishTraceEvent(
      {
        type: "request_started",
        request: {
          requestId: record.requestId,
          purpose: record.purpose,
          ...(record.parentRequestId ? { parentRequestId: record.parentRequestId } : {}),
          ...(record.turnId ? { turnId: record.turnId } : {}),
          ...(record.agent ? { agent: { id: record.agent.id, type: record.agent.type } } : {}),
          ...(record.role ? { role: { ...record.role } } : {}),
          protocol: record.protocol,
          model: record.model.sent,
          startedAt: record.startedAt,
        },
      },
      this.#journal,
    );
  }

  /** A raw event the provider streamed. Kept only at `trace.level: full`. */
  streamEvent(event: unknown): void {
    this.#events?.add(event);
  }

  #measure(request: SentRequest): void {
    if (this.#record) return;
    try {
      const purpose = this.#context.purpose;
      const { part: messages, markers } = measureMessages(request);
      const system = measureSystem(request, purpose);
      const tools = measureTools(request.tools);
      const size =
        request.body &&
        bodySize(request.body, [
          ["system", request.system === undefined ? undefined : system.bytes],
          ["tools", request.tools === undefined ? undefined : request.tools.length > 0 ? tools.bytes : 2],
          ["messages", messages.bytes],
        ]);
      const sinkSessionId = this.#sink?.sessionId ?? this.#state.sink?.sessionId();
      this.#record = {
        requestId: this.requestId,
        purpose,
        ...(this.#context.role ? { role: { ...this.#context.role } } : {}),
        ...(this.#parentRequestId ? { parentRequestId: this.#parentRequestId } : {}),
        ...(sinkSessionId ? { sessionId: sinkSessionId } : {}),
        ...(this.#turnId ? { turnId: this.#turnId } : {}),
        ...(this.#context.agent ? { agent: this.#context.agent } : {}),
        startedAt: this.#startedAt.toISOString(),
        protocol: request.protocol,
        model: { ...(this.#requestedModel ? { requested: this.#requestedModel } : {}), sent: request.model },
        params: {
          ...request.params,
          cacheMarkers: countMarkers(request.system) + countMarkers(request.tools) + markers,
        },
        ...(request.wireBytes !== undefined ? { wireBytes: request.wireBytes } : {}),
        ...(size ?? {}),
        estimated: true,
        system,
        tools,
        messages,
      };
    } catch (error) {
      debugLog("requestTrace", "measure_failed", { message: error instanceof Error ? error.message : String(error) });
    }
  }

  /**
   * Whether the request should be counted: a main-loop request whose first
   * attempt was measured, while records are kept, and not counted yet.
   */
  get wantsTokenCount(): boolean {
    return this.#context.purpose === "main" && this.#record !== null && this.#count === null && traceLevel() !== "off";
  }

  /** Attach the provider's count of the request. `count` must not reject. */
  tokenCount(count: Promise<RequestTokenCount>): void {
    if (!this.wantsTokenCount) return;
    this.#count = count;
    void count.then((result) => {
      this.#tokenCount = result;
      const record = this.#finished;
      if (!record) return;
      record.tokenCount = result;
      pendingCounts.delete(record);
      if (this.#sink) appendTokenCount(this.#sink, record.requestId, result);
      if (this.#journal)
        addToJournal({ kind: "token_count", requestId: record.requestId, tokenCount: result }, this.#journal);
    });
  }

  firstEvent(): void {
    if (this.#firstEventMs === undefined && this.#sentAt !== undefined) {
      this.#firstEventMs = Math.round(performance.now() - this.#sentAt);
    }
  }

  retry(retry: RequestRetry): void {
    this.#retries.push(retry);
  }

  /**
   * The request finished. `assistantMessage` (streaming) or `content`
   * (single-shot) is the model's output, which a `full` record keeps.
   */
  complete(result: {
    stopReason: string;
    usage: Usage;
    assistantMessage?: { content: readonly unknown[] | string };
    content?: readonly unknown[];
  }): void {
    const output = result.content ?? result.assistantMessage?.content;
    this.#finish(
      { stopReason: result.stopReason, usage: { ...result.usage } },
      typeof output === "string" ? [{ type: "text", text: output }] : output,
    );
  }

  fail(category: string): void {
    this.#finish({ stopReason: "error", usage: { input_tokens: 0, output_tokens: 0 }, error: category });
  }

  /** What a `full` record keeps of this request; null when it cannot be built. */
  #content(output: readonly unknown[] | undefined): { content: RequestContent; blobs: ContentBlob[] } | null {
    const sent = this.#sentRequest;
    if (!sent) return null;
    try {
      const secrets = sent.secrets?.() ?? [];
      const redact = { secrets };
      const wire = sent.wire;
      const headers = wire?.headers ?? sent.headers;
      return buildRequestContent({
        body: wire?.body ??
          sent.body ?? {
            model: sent.model,
            ...(sent.system !== undefined ? { system: sent.system } : {}),
            ...(sent.tools !== undefined ? { tools: sent.tools } : {}),
            messages: sent.messages,
          },
        ...(wire?.endpoint ? { endpoint: redactEndpoint(wire.endpoint) } : {}),
        ...(headers ? { headers: redactHeaders(headers, sent.profileHeaders, redact).value } : {}),
        ...(output ? { output } : {}),
        ...(this.#events && this.#events.events.length > 0
          ? { events: this.#events.events, eventsTruncated: this.#events.truncated }
          : {}),
        redact,
      });
    } catch (error) {
      debugLog("requestTrace", "content_failed", { message: error instanceof Error ? error.message : String(error) });
      return null;
    }
  }

  #finish(outcome: Pick<RequestResult, "stopReason" | "usage" | "error">, output?: readonly unknown[]): void {
    if (this.#done) return;
    this.#done = true;
    emitRequestAfter(
      this.requestId,
      this.#context,
      this.#record?.model.sent ?? this.#requestedModel ?? "",
      this.#attempts,
      outcome,
      Math.round(performance.now() - this.#started),
    );
    if (!this.#record) return;
    const record: RequestRecord = {
      ...this.#record,
      result: {
        stopReason: outcome.stopReason,
        usage: outcome.usage,
        durationMs: Math.round(performance.now() - this.#started),
        ...(this.#firstEventMs !== undefined ? { firstEventMs: this.#firstEventMs } : {}),
        attempts: this.#attempts,
        retries: this.#retries,
        ...(outcome.error ? { error: outcome.error } : {}),
      },
      ...(this.#tokenCount ? { tokenCount: this.#tokenCount } : {}),
    };
    const full = this.#full ? this.#content(output) : null;
    if (full) record.content = full.content;
    this.#sentRequest = null;
    this.#events = null;
    this.#finished = record;
    if (this.#count && !this.#tokenCount) {
      const count = this.#count;
      pendingCounts.set(
        record,
        count.then(() => undefined),
      );
    }
    this.#state.latest = record;
    this.#state.latestByPurpose.set(record.purpose, record);
    if (this.#context.conversation) conversations.set(record, this.#context.conversation);
    if (this.#sink) appendRequestRecord(this.#sink, record, full?.blobs);
    if (this.#journal) {
      try {
        const summary = summarizeRequest(record);
        addToJournal({ kind: "request", record: summary }, this.#journal);
        publishTraceEvent({ type: "request_completed", request: summary }, this.#journal);
      } catch (error) {
        debugLog("requestTrace", "journal_failed", { message: error instanceof Error ? error.message : String(error) });
      }
    }
  }
}

/** `tool_choice` as a record shows it: the type, with the tool's name for a forced tool. */
export function toolChoiceName(choice: { type: string; name?: string }): string {
  return choice.type === "tool" && choice.name ? `tool:${choice.name}` : choice.type;
}

export function startRequestTrace(context: RequestTraceContext | undefined, requestedModel?: string): RequestTrace {
  return new RequestTrace(context, requestedModel);
}
