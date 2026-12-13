/**
 * The content of a request recorded at `trace.level: full`.
 *
 * The body actually sent is kept key by key, in order. Small values stay in
 * the request line. Large ones go to `content` lines under the hash of their
 * JSON as sent, written once per record file: a system prompt, a tool list,
 * or a conversation array kept item by item (`messages`, `input`, `contents`),
 * so the messages a request repeats from the previous one cost nothing. The
 * model's output and, when the provider streamed, its raw events are content
 * lines too.
 *
 * Every value is redacted before it is kept (see redact.ts); a value whose
 * JSON exceeds `MAX_BLOB_BYTES` keeps its first bytes only. When nothing was
 * redacted, left out, or cut, joining the parts gives the body byte for byte:
 * `bodyHash` is the hash of the text sent.
 */

import { createHash } from "node:crypto";
import { type RedactOptions, redactValue } from "./redact.js";

/** Keys whose array value is kept item by item. */
const ITEM_KEYS = new Set(["messages", "input", "contents"]);
/** A value whose JSON is longer than this goes to its own content line. */
const INLINE_MAX_BYTES = 512;
/** Content lines keep at most this much of a value's JSON. */
export const MAX_BLOB_BYTES = 1024 * 1024;
/** What a cut content line keeps. */
const HEAD_BYTES = 64 * 1024;
/** Raw stream events kept per request. */
const MAX_EVENT_BYTES = 2 * 1024 * 1024;
const MAX_EVENTS = 10_000;

const digest = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 16);

/** One body key: its value inline, one content line, or one content line per array item. */
export type BodyPart = { value: unknown } | { blob: string } | { items: string[] };

/** What a request record at `full` says about its content. */
export interface RequestContent {
  /** The body as sent, key by key, in order. */
  body: Array<[key: string, part: BodyPart]>;
  /** First 16 hex digits of the SHA-256 of the body text sent. */
  bodyHash: string;
  /** For protocols other than Anthropic: the endpoint (query values redacted). */
  endpoint?: string;
  /** Request headers set by Easy Agent and the profile; credentials redacted. */
  headers?: Record<string, string>;
  /** Content line of the model's output (content blocks), when it produced one. */
  output?: string;
  /** Content line of the raw stream events. */
  events?: string;
  /** Stream events past the limit were not kept. */
  eventsTruncated?: boolean;
  /** Values replaced as credentials or secrets. */
  redactions: number;
  /** Images and inline data replaced by their size and hash. */
  omitted: number;
  /** Content lines cut to `MAX_BLOB_BYTES`. */
  truncated: number;
  /** Set when the record file's content budget was spent: no content line was written for this request. */
  skipped?: "budget";
}

/** One content line before it is written. */
export interface ContentBlob {
  hash: string;
  /** UTF-8 bytes of the value's JSON as sent. */
  bytes: number;
  /** The redacted value, or, when cut, the first bytes of its redacted JSON. */
  value?: unknown;
  head?: string;
}

export interface BuiltContent {
  content: RequestContent;
  blobs: ContentBlob[];
}

interface Kept {
  blob: ContentBlob;
  redactions: number;
  omitted: number;
  truncated: number;
}

/**
 * Content values already built, by the object sent. A conversation sends the
 * same message objects request after request and never changes one after
 * sending it, so each is hashed and redacted once. Keyed also by the
 * credentials redacted, which belong to the profile.
 */
const kept = new WeakMap<object, { secrets: string; kept: Kept }>();

class Builder {
  readonly blobs = new Map<string, ContentBlob>();
  redactions = 0;
  omitted = 0;
  truncated = 0;
  readonly #secrets: string;

  constructor(private readonly options: RedactOptions) {
    this.#secrets = JSON.stringify(options.secrets ?? []);
  }

  redact<T>(value: T): T {
    const result = redactValue(value, this.options);
    this.redactions += result.redactions;
    this.omitted += result.omitted;
    return result.value;
  }

  #add(entry: Kept): string {
    this.redactions += entry.redactions;
    this.omitted += entry.omitted;
    this.truncated += entry.truncated;
    this.blobs.set(entry.blob.hash, entry.blob);
    return entry.blob.hash;
  }

  /** Keep `value` as a content line; returns its hash. */
  blob(value: unknown, json?: string): string {
    const cached = value !== null && typeof value === "object" ? kept.get(value) : undefined;
    if (cached && cached.secrets === this.#secrets) return this.#add(cached.kept);
    const text = json ?? JSON.stringify(value) ?? "null";
    const hash = digest(text);
    const result = redactValue(value, this.options);
    const redacted = JSON.stringify(result.value) ?? "null";
    const bytes = Buffer.byteLength(text);
    const cut = Buffer.byteLength(redacted) > MAX_BLOB_BYTES;
    const entry: Kept = {
      blob: cut
        ? { hash, bytes, head: Buffer.from(redacted).subarray(0, HEAD_BYTES).toString("utf8") }
        : { hash, bytes, value: result.value },
      redactions: result.redactions,
      omitted: result.omitted,
      truncated: cut ? 1 : 0,
    };
    if (value !== null && typeof value === "object") kept.set(value, { secrets: this.#secrets, kept: entry });
    if (this.blobs.has(hash)) return hash;
    return this.#add(entry);
  }

  part(key: string, value: unknown): BodyPart {
    if (ITEM_KEYS.has(key) && Array.isArray(value)) {
      return { items: value.map((item) => this.blob(item === undefined ? null : item)) };
    }
    const json = JSON.stringify(value);
    if (json !== undefined && Buffer.byteLength(json) > INLINE_MAX_BYTES) return { blob: this.blob(value, json) };
    return { value: this.redact(value) };
  }
}

export interface ContentInput {
  /** The body sent, as an object (before serialization). */
  body: object;
  endpoint?: string;
  headers?: Record<string, string>;
  /** The model's output content blocks. */
  output?: readonly unknown[];
  events?: readonly unknown[];
  eventsTruncated?: boolean;
  redact: RedactOptions;
}

/** Split, redact, and hash what a `full` record keeps of one request. */
export function buildRequestContent(input: ContentInput): BuiltContent {
  const builder = new Builder(input.redact);
  const bodyText = JSON.stringify(input.body);
  // The body's own values, in serialization order; JSON leaves out undefined and functions.
  const body: RequestContent["body"] = Object.entries(input.body)
    .filter(([, value]) => value !== undefined && typeof value !== "function" && typeof value !== "symbol")
    .map(([key, value]) => [key, builder.part(key, value)]);
  const content: RequestContent = {
    body,
    bodyHash: digest(bodyText),
    ...(input.endpoint ? { endpoint: input.endpoint } : {}),
    ...(input.headers ? { headers: input.headers } : {}),
    redactions: 0,
    omitted: 0,
    truncated: 0,
  };
  if (input.output && input.output.length > 0) content.output = builder.blob(input.output);
  if (input.events && input.events.length > 0) {
    content.events = builder.blob(input.events);
    if (input.eventsTruncated) content.eventsTruncated = true;
  }
  content.redactions = builder.redactions;
  content.omitted = builder.omitted;
  content.truncated = builder.truncated;
  return { content, blobs: [...builder.blobs.values()] };
}

/** Raw stream events of one request, bounded by count and size. */
export class EventCapture {
  readonly events: unknown[] = [];
  truncated = false;
  #bytes = 0;

  add(event: unknown): void {
    if (this.truncated) return;
    let json: string | undefined;
    try {
      json = JSON.stringify(event);
    } catch {
      return;
    }
    if (json === undefined) return;
    const bytes = Buffer.byteLength(json);
    if (this.events.length >= MAX_EVENTS || this.#bytes + bytes > MAX_EVENT_BYTES) {
      this.truncated = true;
      return;
    }
    this.#bytes += bytes;
    this.events.push(JSON.parse(json));
  }
}

/**
 * The body a `full` record describes, rebuilt from its parts and content
 * lines. Null when a content line is missing or was cut.
 */
export function rebuildBody(
  content: Pick<RequestContent, "body">,
  blobOf: (hash: string) => ContentBlob | undefined,
): Record<string, unknown> | null {
  const body: Record<string, unknown> = {};
  const value = (hash: string): { ok: true; value: unknown } | { ok: false } => {
    const blob = blobOf(hash);
    return blob && "value" in blob && blob.head === undefined ? { ok: true, value: blob.value } : { ok: false };
  };
  for (const [key, part] of content.body) {
    if ("value" in part) body[key] = part.value;
    else if ("blob" in part) {
      const found = value(part.blob);
      if (!found.ok) return null;
      body[key] = found.value;
    } else {
      const items: unknown[] = [];
      for (const hash of part.items) {
        const found = value(hash);
        if (!found.ok) return null;
        items.push(found.value);
      }
      body[key] = items;
    }
  }
  return body;
}
