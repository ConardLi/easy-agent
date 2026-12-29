/**
 * Test-only model replay server, cassette format, normalizer, and deterministic
 * request verifier.
 *
 * Replays recorded model outputs (streaming text chunks, thinking blocks,
 * single or multiple tool calls, exact usage and cache counters, stop reasons,
 * API errors with headers, and mid-stream aborts) in strict sequence while
 * checking every incoming request byte-for-byte against the recorded expectation
 * after explicit, minimal normalization.
 *
 * This module lives under `src/scripts/` and is never bundled into the
 * published package or registered as a user-facing model provider.
 */

import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import type { ModelProfileConfig } from "../../config/modelSchema.js";

// ─── Types ───────────────────────────────────────────────────────────────

export interface ReplayUsage {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
}

export type ReplayContentBlock =
  | {
      type: "text";
      text: string;
      /** Optional explicit SSE text_delta fragments (must concatenate to `text`). */
      chunks?: string[];
    }
  | {
      type: "thinking";
      thinking: string;
      chunks?: string[];
      signature?: string;
    }
  | {
      type: "tool_use";
      id: string;
      name: string;
      input: Record<string, unknown>;
      /** Optional explicit SSE input_json_delta fragments. */
      inputChunks?: string[];
      /** Split serialized input JSON into fixed-size fragments when `inputChunks` is unset. */
      inputChunkSize?: number;
    };

export type ReplayStopReason = "end_turn" | "tool_use" | "max_tokens" | "stop_sequence";

export interface ReplayMessageResponse {
  kind: "message";
  id?: string;
  model?: string;
  content: ReplayContentBlock[];
  stopReason: ReplayStopReason;
  usage: ReplayUsage;
  /** Delay before sending the response (or finishing a held stream). */
  delayMs?: number;
  /**
   * Flush `message_start` and the first content chunk, then hold the SSE stream
   * open for up to this many ms so a test can deterministically abort mid-stream.
   */
  holdAfterFirstChunkMs?: number;
  /** End the body after content, before the terminal message_delta / message_stop. */
  interrupt?: "eof" | "overload" | "disconnect";
}

export interface ReplayErrorResponse {
  kind: "error";
  status: number;
  errorType?: string;
  message: string;
  headers?: Record<string, string>;
  delayMs?: number;
}

export interface ReplayAbortResponse {
  kind: "abort";
  id?: string;
  model?: string;
  /** Partial content flushed before holding the stream open for client abort. */
  partialContent?: ReplayContentBlock[];
  usage?: Pick<ReplayUsage, "input_tokens" | "cache_creation_input_tokens" | "cache_read_input_tokens">;
  /** Safety timeout (ms) if the client fails to abort. Defaults to 10_000. */
  timeoutMs?: number;
}

export type ReplayResponse = ReplayMessageResponse | ReplayErrorResponse | ReplayAbortResponse;

export interface NormalizedReplayRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

export interface ReplayStep {
  label?: string;
  request?: NormalizedReplayRequest;
  response: ReplayResponse;
  expectClientAbort?: boolean;
}

export interface ReplayCassette {
  version: 1;
  name: string;
  description: string;
  normalizedFields: readonly string[];
  /** Deduplicated content blobs (long strings and tool definitions) referenced via `{ "$ref": "<id>" }`. */
  content: Record<string, unknown>;
  steps: ReplayStep[];
}

export interface RawCapturedRequest {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, unknown>;
  rawBody: string;
}

export interface RecordedReplayExchange {
  index: number;
  request: RawCapturedRequest;
  abortedByClient: boolean;
  stepAssigned: boolean;
}

export interface ReplayMismatch {
  kind: "missing_request" | "extra_request" | "order_mismatch" | "request_mismatch" | "abort_mismatch";
  stepIndex: number;
  label?: string;
  jsonPath?: string;
  message: string;
}

export interface ReplayVerificationResult {
  ok: boolean;
  mismatches: ReplayMismatch[];
  summary: string;
}

export interface ReplayServer {
  readonly baseURL: string;
  readonly exchanges: RecordedReplayExchange[];
  readonly countRequests: RawCapturedRequest[];
  remaining(): number;
  /** Resolves once the 0-based `index` request has been received by the server. */
  waitForRequest(index: number, timeoutMs?: number): Promise<RecordedReplayExchange>;
  /** Resolves once the server has flushed the initial SSE chunk for 0-based request `index`. */
  waitForStreamStarted(index: number, timeoutMs?: number): Promise<void>;
  /** Resolves once the client closes/aborts the connection for 0-based request `index`. */
  waitForClientAbort(index: number, timeoutMs?: number): Promise<void>;
  start(): Promise<void>;
  close(): Promise<void>;
}

// ─── Constants & Profile ─────────────────────────────────────────────────

export const REPLAY_MODEL = "replay-fixture-model";
export const REPLAY_API_KEY = "replay-fixture-token";
export const PLATFORM_ONLY_TOOLS = process.platform === "win32" ? ["PowerShell"] : [];

/**
 * Explicit list of fields normalized before request comparison.
 * System prompt content, tool schemas, cache markers, parameters, and message
 * bodies are never ignored or dropped.
 */
export const NORMALIZED_FIELDS = [
  "temp_paths",
  "project_memory_key",
  "local_date",
  "operating_system",
  "host_port",
  "uuids",
  "plan_slug",
  "subagent_duration_ms",
  "platform_only_tools",
  "http_headers",
  "object_key_order",
] as const;

const KEPT_HEADERS = ["anthropic-beta", "anthropic-version", "content-type"] as const;

export function replayProfile(baseURL: string, model = REPLAY_MODEL): ModelProfileConfig {
  return {
    protocol: "anthropic",
    model,
    baseURL,
    apiKey: REPLAY_API_KEY,
    capabilities: { contextWindow: 200_000, tools: true },
  };
}

// ─── Normalization ───────────────────────────────────────────────────────

export interface ReplayNormalizerOptions {
  root: string;
  home: string;
  cwd: string;
  projectKey: string;
  localDate: string;
  extraReplacements?: Array<[string, string]>;
}

export interface ReplayNormalizer {
  readonly platformTools: string[];
  normalizeRequest(raw: RawCapturedRequest): NormalizedReplayRequest;
}

export function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((key) => [key, sortKeys((value as Record<string, unknown>)[key])]),
    );
  }
  return value;
}

function pickProviderHeaders(headers: Record<string, string | string[] | undefined>): Record<string, string> {
  const picked: Record<string, string> = {};
  for (const name of KEPT_HEADERS) {
    const value = headers[name];
    if (value !== undefined) picked[name] = Array.isArray(value) ? value.join(",") : value;
  }
  return picked;
}

export function createReplayNormalizer(options: ReplayNormalizerOptions): ReplayNormalizer {
  const replacements: Array<[string, string]> = [
    ...(options.extraReplacements ?? []),
    [options.projectKey, "<PROJECT_KEY>"],
    [options.cwd, "<CWD>"],
    [options.home, "<HOME>"],
    [options.root, "<TMP>"],
    [options.localDate, "<DATE>"],
    [process.execPath, "<NODE>"],
  ];
  const platformTools: string[] = [];

  const normalizeString = (value: string): string => {
    let out = value;
    for (const [from, to] of replacements) {
      if (from) out = out.split(from).join(to);
    }
    return out
      .replace(/<(?:CWD|HOME|TMP)>[^\s)"'`]*/g, (match) => match.replace(/\\/g, "/"))
      .replace(/(- Operating system: ).*/g, "$1<OS>")
      .replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:<PORT>")
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<UUID>")
      .replace(/plans\/[0-9a-f]{8}\.md/g, "plans/<SLUG>.md")
      .replace(/(\| duration: )\d+(ms)/g, "$1<DURATION_MS>$2");
  };

  const normalizeValue = (value: unknown): unknown => {
    if (typeof value === "string") return normalizeString(value);
    if (Array.isArray(value)) return value.map(normalizeValue);
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalizeValue(item)]));
    }
    return value;
  };

  const dropPlatformTools = (body: Record<string, unknown>): void => {
    if (!Array.isArray(body.tools)) return;
    body.tools = (body.tools as Array<Record<string, unknown>>).filter((tool) => {
      const name = typeof tool.name === "string" ? tool.name : undefined;
      if (!name || !PLATFORM_ONLY_TOOLS.includes(name)) return true;
      if (!platformTools.includes(name)) platformTools.push(name);
      return false;
    });
  };

  return {
    platformTools,
    normalizeRequest(raw: RawCapturedRequest): NormalizedReplayRequest {
      const normalizedBody = normalizeValue(raw.body) as Record<string, unknown>;
      dropPlatformTools(normalizedBody);
      return {
        method: raw.method.toUpperCase(),
        path: normalizeString(raw.path),
        headers: sortKeys(pickProviderHeaders(raw.headers)) as Record<string, string>,
        body: sortKeys(normalizedBody) as Record<string, unknown>,
      };
    },
  };
}

// ─── Content Deduplication (Pack / Unpack) ───────────────────────────────

const LONG_STRING_THRESHOLD = 200;

function isRefObject(value: unknown): value is { $ref: string } {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value as Record<string, unknown>).length === 1 &&
    typeof (value as { $ref?: unknown }).$ref === "string"
  );
}

class BlobTable {
  readonly content: Record<string, unknown> = {};
  readonly #ids = new Map<string, string>();
  #counts = { S: 0, T: 0 };

  ref(kind: "S" | "T", value: unknown): { $ref: string } {
    const canonical = JSON.stringify(sortKeys(value));
    const key = `${kind}:${createHash("sha256").update(canonical).digest("hex")}`;
    let id = this.#ids.get(key);
    if (!id) {
      this.#counts[kind] += 1;
      id = `${kind}${this.#counts[kind]}`;
      this.#ids.set(key, id);
      this.content[id] = sortKeys(value);
    }
    return { $ref: id };
  }
}

function packRequest(request: NormalizedReplayRequest, table: BlobTable): NormalizedReplayRequest {
  const walk = (value: unknown): unknown => {
    if (typeof value === "string") {
      return value.length > LONG_STRING_THRESHOLD ? table.ref("S", value) : value;
    }
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v)]));
    }
    return value;
  };

  const packedBody: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(request.body)) {
    if (key === "tools" && Array.isArray(value)) {
      packedBody.tools = value.map((tool) => {
        if (!tool || typeof tool !== "object" || Array.isArray(tool)) return walk(tool);
        const { cache_control: cacheControl, ...definition } = tool as Record<string, unknown>;
        const ref = table.ref("T", definition);
        return cacheControl !== undefined ? { ...ref, cache_control: sortKeys(cacheControl) } : ref;
      });
    } else {
      packedBody[key] = walk(value);
    }
  }

  return sortKeys({
    method: request.method,
    path: request.path,
    headers: request.headers,
    body: packedBody,
  }) as NormalizedReplayRequest;
}

export function unpackRequest(
  request: NormalizedReplayRequest,
  content: Record<string, unknown> = {},
): NormalizedReplayRequest {
  const expand = (value: unknown): unknown => {
    if (isRefObject(value)) {
      if (!(value.$ref in content)) {
        throw new Error(`Replay cassette references missing content key "${value.$ref}"`);
      }
      return expand(content[value.$ref]);
    }
    if (Array.isArray(value)) return value.map(expand);
    if (value && typeof value === "object") {
      const obj = value as Record<string, unknown>;
      if (typeof obj.$ref === "string") {
        if (!(obj.$ref in content)) {
          throw new Error(`Replay cassette references missing content key "${obj.$ref}"`);
        }
        const base = expand(content[obj.$ref]);
        if (!base || typeof base !== "object" || Array.isArray(base)) {
          throw new Error(`Replay cassette content "${obj.$ref}" must be an object when merged with extra keys`);
        }
        const merged: Record<string, unknown> = { ...(base as Record<string, unknown>) };
        for (const [key, item] of Object.entries(obj)) {
          if (key === "$ref") continue;
          merged[key] = expand(item);
        }
        return merged;
      }
      return Object.fromEntries(Object.entries(obj).map(([key, item]) => [key, expand(item)]));
    }
    return value;
  };
  return sortKeys(expand(request)) as NormalizedReplayRequest;
}

export function packCassette(
  meta: { name: string; description: string; normalizedFields?: readonly string[] },
  steps: ReplayStep[],
): ReplayCassette {
  const table = new BlobTable();
  const packedSteps: ReplayStep[] = steps.map((step) => ({
    ...(step.label ? { label: step.label } : {}),
    ...(step.request ? { request: packRequest(step.request, table) } : {}),
    response: sortKeys(step.response) as ReplayResponse,
    ...(step.expectClientAbort ? { expectClientAbort: true } : {}),
  }));
  return {
    version: 1,
    name: meta.name,
    description: meta.description,
    normalizedFields: meta.normalizedFields ?? [...NORMALIZED_FIELDS],
    content: table.content,
    steps: packedSteps,
  };
}

// ─── Sanitization / Security Check ───────────────────────────────────────

const FORBIDDEN_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ["Anthropic API key", /sk-ant-[A-Za-z0-9_-]{20,}/],
  ["OpenAI API key", /\bsk-(?:proj-)?[A-Za-z0-9]{32,}/],
  ["GitHub token", /\bgh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{50,}/],
  ["Slack token", /xox[abprs]-[A-Za-z0-9-]{10,}/],
  ["npm token", /\bnpm_[A-Za-z0-9]{36}\b/],
  ["AWS access key", /\bAKIA[0-9A-Z]{16}\b/],
  ["authorization header", /"(?:authorization|x-api-key|x-goog-api-key)"\s*:/i],
  ["Bearer credential", /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/],
  ["macOS user home path", /\/Users\/[A-Za-z0-9._-]+\//],
  ["Linux user home path", /\/home\/[A-Za-z0-9._-]+\//],
  ["Windows user home path", /[A-Za-z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/)[A-Za-z0-9._-]+(?:\\{1,2}|\/)/],
];

export function findCassetteViolations(
  cassetteText: string,
  options: { extraForbidden?: string[]; includeLocalEnvironment?: boolean } = {},
): string[] {
  const hits: string[] = [];
  for (const [label, pattern] of FORBIDDEN_PATTERNS) {
    if (pattern.test(cassetteText)) hits.push(label);
  }
  if (options.includeLocalEnvironment !== false) {
    const home = os.homedir();
    if (home.length > 3 && cassetteText.includes(home)) {
      hits.push("local HOME path");
    }
  }
  for (const literal of options.extraForbidden ?? []) {
    if (literal && cassetteText.includes(literal)) {
      hits.push(`forbidden literal (${literal.slice(0, 12)}...)`);
    }
  }
  return hits;
}

export function assertCassetteClean(
  cassetteText: string,
  options: { label?: string; extraForbidden?: string[]; includeLocalEnvironment?: boolean } = {},
): void {
  const hits = findCassetteViolations(cassetteText, options);
  if (hits.length > 0) {
    throw new Error(
      `Replay cassette${options.label ? ` "${options.label}"` : ""} contains forbidden credentials or private data: ${hits.join(", ")}`,
    );
  }
}

// ─── Deterministic Diffing ───────────────────────────────────────────────

const MAX_DIFFS_PER_STEP = 10;

function formatStringDiff(expected: string, actual: string): string {
  const minLen = Math.min(expected.length, actual.length);
  let offset = 0;
  while (offset < minLen && expected.charCodeAt(offset) === actual.charCodeAt(offset)) offset += 1;

  const prefix = expected.slice(0, offset);
  const byteOffset = Buffer.byteLength(prefix, "utf8");
  const linesBefore = prefix.split("\n");
  const line = linesBefore.length;
  const col = linesBefore[linesBefore.length - 1]!.length + 1;

  const contextStart = Math.max(0, offset - 24);
  const expectedSlice = expected.slice(contextStart, Math.min(expected.length, offset + 40));
  const actualSlice = actual.slice(contextStart, Math.min(actual.length, offset + 40));
  return (
    `string differs at byte ${byteOffset} (line ${line}, col ${col}; ` +
    `expected ${Buffer.byteLength(expected, "utf8")}B, actual ${Buffer.byteLength(actual, "utf8")}B)\n` +
    `    expected: ${JSON.stringify(expectedSlice)}\n` +
    `    actual:   ${JSON.stringify(actualSlice)}`
  );
}

function previewValue(value: unknown): string {
  const json = JSON.stringify(value);
  return json.length > 160 ? `${json.slice(0, 157)}...` : json;
}

function diffValues(
  expected: unknown,
  actual: unknown,
  jsonPath: string,
  stepIndex: number,
  label: string | undefined,
  out: ReplayMismatch[],
): void {
  if (out.length >= MAX_DIFFS_PER_STEP) return;
  if (expected === actual) return;

  if (typeof expected === "string" && typeof actual === "string") {
    out.push({
      kind: "request_mismatch",
      stepIndex,
      label,
      jsonPath,
      message: `${jsonPath}: ${formatStringDiff(expected, actual)}`,
    });
    return;
  }

  if (Array.isArray(expected) && Array.isArray(actual)) {
    if (expected.length !== actual.length) {
      out.push({
        kind: "request_mismatch",
        stepIndex,
        label,
        jsonPath,
        message: `${jsonPath}: array length expected ${expected.length}, got ${actual.length}`,
      });
    }
    const count = Math.min(expected.length, actual.length);
    for (let i = 0; i < count; i += 1) {
      diffValues(expected[i], actual[i], `${jsonPath}[${i}]`, stepIndex, label, out);
      if (out.length >= MAX_DIFFS_PER_STEP) return;
    }
    return;
  }

  if (
    expected &&
    actual &&
    typeof expected === "object" &&
    typeof actual === "object" &&
    !Array.isArray(expected) &&
    !Array.isArray(actual)
  ) {
    const expObj = expected as Record<string, unknown>;
    const actObj = actual as Record<string, unknown>;
    const keys = [...new Set([...Object.keys(expObj), ...Object.keys(actObj)])].sort();
    for (const key of keys) {
      const childPath = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)
        ? `${jsonPath}.${key}`
        : `${jsonPath}[${JSON.stringify(key)}]`;
      if (!(key in expObj)) {
        out.push({
          kind: "request_mismatch",
          stepIndex,
          label,
          jsonPath: childPath,
          message: `${childPath}: unexpected key with value ${previewValue(actObj[key])}`,
        });
      } else if (!(key in actObj)) {
        out.push({
          kind: "request_mismatch",
          stepIndex,
          label,
          jsonPath: childPath,
          message: `${childPath}: missing expected key (expected ${previewValue(expObj[key])})`,
        });
      } else {
        diffValues(expObj[key], actObj[key], childPath, stepIndex, label, out);
      }
      if (out.length >= MAX_DIFFS_PER_STEP) return;
    }
    return;
  }

  out.push({
    kind: "request_mismatch",
    stepIndex,
    label,
    jsonPath,
    message: `${jsonPath}: expected ${previewValue(expected)}, got ${previewValue(actual)}`,
  });
}

export function diffReplayRequest(
  expected: NormalizedReplayRequest,
  actual: NormalizedReplayRequest,
  stepIndex: number,
  label?: string,
): ReplayMismatch[] {
  const mismatches: ReplayMismatch[] = [];
  diffValues(sortKeys(expected), sortKeys(actual), "$", stepIndex, label, mismatches);
  return mismatches;
}

export interface ActualReplayExchange {
  request: NormalizedReplayRequest;
  abortedByClient?: boolean;
}

export function verifyReplayExchanges(
  steps: readonly ReplayStep[],
  actual: readonly ActualReplayExchange[],
  content: Record<string, unknown> = {},
): ReplayVerificationResult {
  const expandedExpected = steps.map((step) => (step.request ? unpackRequest(step.request, content) : undefined));
  const expectedSerialized = expandedExpected.map((req) => (req ? JSON.stringify(sortKeys(req)) : undefined));
  const mismatches: ReplayMismatch[] = [];

  const sharedCount = Math.min(steps.length, actual.length);
  for (let i = 0; i < sharedCount; i += 1) {
    const step = steps[i]!;
    const expected = expandedExpected[i];
    const actualEntry = actual[i]!;
    const actualCanon = JSON.stringify(sortKeys(actualEntry.request));

    if (expected) {
      if (actualCanon !== expectedSerialized[i]) {
        const matchedOther = expectedSerialized.findIndex((serialized, idx) => idx !== i && serialized === actualCanon);
        if (matchedOther !== -1) {
          const otherLabel = steps[matchedOther]?.label ? ` (${steps[matchedOther]!.label})` : "";
          mismatches.push({
            kind: "order_mismatch",
            stepIndex: i,
            label: step.label,
            message: `step #${i + 1}${step.label ? ` (${step.label})` : ""} received request matching expected step #${matchedOther + 1}${otherLabel} (out of order)`,
          });
        }
        mismatches.push(...diffReplayRequest(expected, actualEntry.request, i, step.label));
      }
    }

    if (step.expectClientAbort !== undefined && actualEntry.abortedByClient !== undefined) {
      if (step.expectClientAbort !== actualEntry.abortedByClient) {
        mismatches.push({
          kind: "abort_mismatch",
          stepIndex: i,
          label: step.label,
          message: `step #${i + 1}${step.label ? ` (${step.label})` : ""}: expected abortedByClient=${String(step.expectClientAbort)}, got ${String(actualEntry.abortedByClient)}`,
        });
      }
    }
  }

  if (actual.length < steps.length) {
    for (let i = actual.length; i < steps.length; i += 1) {
      const step = steps[i]!;
      mismatches.push({
        kind: "missing_request",
        stepIndex: i,
        label: step.label,
        message: `missing expected request #${i + 1}${step.label ? ` (${step.label})` : ""}`,
      });
    }
  } else if (actual.length > steps.length) {
    for (let i = steps.length; i < actual.length; i += 1) {
      const extra = actual[i]!;
      mismatches.push({
        kind: "extra_request",
        stepIndex: i,
        message: `unexpected extra request #${i + 1}: ${extra.request.method} ${extra.request.path}`,
      });
    }
  }

  const ok = mismatches.length === 0;
  const summary = ok
    ? `matched all ${steps.length} request(s)`
    : `${mismatches.length} mismatch(es) across ${Math.max(steps.length, actual.length)} request(s):\n${formatReplayMismatches(mismatches)}`;
  return { ok, mismatches, summary };
}

export function formatReplayMismatches(mismatches: readonly ReplayMismatch[]): string {
  return mismatches
    .map((m) => {
      const prefix = `  [step #${m.stepIndex + 1}${m.label ? ` ${m.label}` : ""} | ${m.kind}]`;
      return `${prefix} ${m.message}`;
    })
    .join("\n");
}

// ─── SSE & JSON Rendering ────────────────────────────────────────────────

function sse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function splitFragments(text: string, chunkSize: number | undefined): string[] {
  if (!chunkSize || chunkSize <= 0) return [text];
  const parts: string[] = [];
  for (let start = 0; start < text.length; start += chunkSize) {
    parts.push(text.slice(start, start + chunkSize));
  }
  return parts;
}

function buildSseEvents(response: ReplayMessageResponse, seq: number): string[] {
  const events: string[] = [
    sse("message_start", {
      type: "message_start",
      message: {
        id: response.id ?? `msg_replay_${seq}`,
        type: "message",
        role: "assistant",
        model: response.model ?? REPLAY_MODEL,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: response.usage.input_tokens,
          output_tokens: 0,
          ...(response.usage.cache_creation_input_tokens !== undefined
            ? { cache_creation_input_tokens: response.usage.cache_creation_input_tokens }
            : {}),
          ...(response.usage.cache_read_input_tokens !== undefined
            ? { cache_read_input_tokens: response.usage.cache_read_input_tokens }
            : {}),
        },
      },
    }),
  ];

  response.content.forEach((block, index) => {
    if (block.type === "text") {
      events.push(
        sse("content_block_start", {
          type: "content_block_start",
          index,
          content_block: { type: "text", text: "" },
        }),
      );
      const chunks = block.chunks && block.chunks.length > 0 ? block.chunks : [block.text];
      for (const chunk of chunks) {
        events.push(
          sse("content_block_delta", {
            type: "content_block_delta",
            index,
            delta: { type: "text_delta", text: chunk },
          }),
        );
      }
      events.push(sse("content_block_stop", { type: "content_block_stop", index }));
      return;
    }

    if (block.type === "thinking") {
      events.push(
        sse("content_block_start", {
          type: "content_block_start",
          index,
          content_block: { type: "thinking", thinking: "" },
        }),
      );
      const chunks = block.chunks && block.chunks.length > 0 ? block.chunks : [block.thinking];
      for (const chunk of chunks) {
        events.push(
          sse("content_block_delta", {
            type: "content_block_delta",
            index,
            delta: { type: "thinking_delta", thinking: chunk },
          }),
        );
      }
      if (block.signature) {
        events.push(
          sse("content_block_delta", {
            type: "content_block_delta",
            index,
            delta: { type: "signature_delta", signature: block.signature },
          }),
        );
      }
      events.push(sse("content_block_stop", { type: "content_block_stop", index }));
      return;
    }

    events.push(
      sse("content_block_start", {
        type: "content_block_start",
        index,
        content_block: { type: "tool_use", id: block.id, name: block.name, input: {} },
      }),
    );
    const jsonChunks =
      block.inputChunks && block.inputChunks.length > 0
        ? block.inputChunks
        : splitFragments(JSON.stringify(block.input), block.inputChunkSize);
    for (const partial_json of jsonChunks) {
      events.push(
        sse("content_block_delta", {
          type: "content_block_delta",
          index,
          delta: { type: "input_json_delta", partial_json },
        }),
      );
    }
    events.push(sse("content_block_stop", { type: "content_block_stop", index }));
  });

  events.push(
    sse("message_delta", {
      type: "message_delta",
      delta: { stop_reason: response.stopReason, stop_sequence: null },
      usage: { output_tokens: response.usage.output_tokens },
    }),
    sse("message_stop", { type: "message_stop" }),
  );
  return events;
}

function buildJsonMessage(response: ReplayMessageResponse, seq: number): Record<string, unknown> {
  return {
    id: response.id ?? `msg_replay_${seq}`,
    type: "message",
    role: "assistant",
    model: response.model ?? REPLAY_MODEL,
    content: response.content.map((block) => {
      if (block.type === "text") return { type: "text", text: block.text };
      if (block.type === "thinking") {
        return {
          type: "thinking",
          thinking: block.thinking,
          ...(block.signature ? { signature: block.signature } : {}),
        };
      }
      return { type: "tool_use", id: block.id, name: block.name, input: block.input };
    }),
    stop_reason: response.stopReason,
    stop_sequence: null,
    usage: {
      input_tokens: response.usage.input_tokens,
      output_tokens: response.usage.output_tokens,
      ...(response.usage.cache_creation_input_tokens !== undefined
        ? { cache_creation_input_tokens: response.usage.cache_creation_input_tokens }
        : {}),
      ...(response.usage.cache_read_input_tokens !== undefined
        ? { cache_read_input_tokens: response.usage.cache_read_input_tokens }
        : {}),
    },
  };
}

function buildPartialAbortSse(response: ReplayAbortResponse, seq: number): string {
  const events: string[] = [
    sse("message_start", {
      type: "message_start",
      message: {
        id: response.id ?? `msg_replay_${seq}`,
        type: "message",
        role: "assistant",
        model: response.model ?? REPLAY_MODEL,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: response.usage?.input_tokens ?? 10,
          output_tokens: 0,
          ...(response.usage?.cache_creation_input_tokens !== undefined
            ? { cache_creation_input_tokens: response.usage.cache_creation_input_tokens }
            : {}),
          ...(response.usage?.cache_read_input_tokens !== undefined
            ? { cache_read_input_tokens: response.usage.cache_read_input_tokens }
            : {}),
        },
      },
    }),
  ];

  for (const [index, block] of (response.partialContent ?? []).entries()) {
    if (block.type === "text") {
      events.push(
        sse("content_block_start", {
          type: "content_block_start",
          index,
          content_block: { type: "text", text: "" },
        }),
      );
      const chunks = block.chunks && block.chunks.length > 0 ? block.chunks : [block.text];
      for (const chunk of chunks) {
        events.push(
          sse("content_block_delta", {
            type: "content_block_delta",
            index,
            delta: { type: "text_delta", text: chunk },
          }),
        );
      }
    }
  }
  return events.join("");
}

// ─── Replay HTTP Server ──────────────────────────────────────────────────

export function createReplayServer(steps: readonly ReplayStep[]): ReplayServer {
  const queue = [...steps];
  const exchanges: RecordedReplayExchange[] = [];
  const countRequests: RawCapturedRequest[] = [];
  const activeTimers = new Set<NodeJS.Timeout>();

  const requestWaiters = new Map<number, Array<(ex: RecordedReplayExchange) => void>>();
  const streamStarted = new Set<number>();
  const streamStartWaiters = new Map<number, Array<() => void>>();
  const clientAborted = new Set<number>();
  const clientAbortWaiters = new Map<number, Array<() => void>>();

  const notifyRequest = (ex: RecordedReplayExchange): void => {
    const waiters = requestWaiters.get(ex.index);
    if (!waiters) return;
    requestWaiters.delete(ex.index);
    for (const resolve of waiters) resolve(ex);
  };

  const notifyStreamStarted = (index: number): void => {
    streamStarted.add(index);
    const waiters = streamStartWaiters.get(index);
    if (!waiters) return;
    streamStartWaiters.delete(index);
    for (const resolve of waiters) resolve();
  };

  const notifyClientAbort = (index: number): void => {
    clientAborted.add(index);
    const waiters = clientAbortWaiters.get(index);
    if (!waiters) return;
    clientAbortWaiters.delete(index);
    for (const resolve of waiters) resolve();
  };

  const schedule = (fn: () => void, ms: number): NodeJS.Timeout => {
    const timer = setTimeout(() => {
      activeTimers.delete(timer);
      fn();
    }, ms);
    timer.unref();
    activeTimers.add(timer);
    return timer;
  };

  const handleRequest = (request: IncomingMessage, response: ServerResponse): void => {
    if (request.method === "GET" && request.url?.startsWith("/v1/models")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          data: [{ type: "model", id: REPLAY_MODEL, display_name: "Replay", created_at: "2026-01-01T00:00:00Z" }],
          has_more: false,
          first_id: REPLAY_MODEL,
          last_id: REPLAY_MODEL,
        }),
      );
      return;
    }

    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(rawBody || "{}") as Record<string, unknown>;
      } catch {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "bad JSON" } }));
        return;
      }

      const captured: RawCapturedRequest = {
        method: request.method ?? "POST",
        path: request.url ?? "",
        headers: { ...request.headers },
        body,
        rawBody,
      };

      if (captured.path.startsWith("/v1/messages/count_tokens")) {
        countRequests.push(captured);
        response.writeHead(404, { "content-type": "application/json" });
        response.end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: "Not found" } }));
        return;
      }

      const index = exchanges.length;
      const step = queue.shift();
      const exchange: RecordedReplayExchange = {
        index,
        request: captured,
        abortedByClient: false,
        stepAssigned: step !== undefined,
      };
      exchanges.push(exchange);
      notifyRequest(exchange);

      let settled = false;
      let holdTimer: NodeJS.Timeout | undefined;
      const onClose = () => {
        if (settled || response.writableEnded) return;
        settled = true;
        if (holdTimer) {
          clearTimeout(holdTimer);
          activeTimers.delete(holdTimer);
        }
        exchange.abortedByClient = true;
        notifyClientAbort(index);
      };
      request.on("close", onClose);
      response.on("close", onClose);

      if (!step) {
        settled = true;
        response.writeHead(500, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            type: "error",
            error: { type: "api_error", message: `replay script exhausted at request #${index + 1}` },
          }),
        );
        return;
      }

      const reply = step.response;
      if (reply.kind === "error") {
        const sendError = () => {
          if (settled) return;
          settled = true;
          response.writeHead(reply.status, {
            "content-type": "application/json",
            ...(reply.headers ?? {}),
          });
          response.end(
            JSON.stringify({
              type: "error",
              error: {
                type: reply.errorType ?? "invalid_request_error",
                message: reply.message,
              },
            }),
          );
        };
        if (reply.delayMs) holdTimer = schedule(sendError, reply.delayMs);
        else sendError();
        return;
      }

      if (reply.kind === "abort") {
        if (reply.partialContent && reply.partialContent.length > 0) {
          response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
          response.flushHeaders();
          const partial = buildPartialAbortSse(reply, index + 1);
          response.write(partial, () => notifyStreamStarted(index));
        }
        holdTimer = schedule(() => {
          if (settled) return;
          settled = true;
          if (!response.headersSent) {
            response.writeHead(499, { "content-type": "application/json" });
          }
          response.end();
        }, reply.timeoutMs ?? 10_000);
        return;
      }

      if (body.stream !== true) {
        const sendJson = () => {
          if (settled) return;
          settled = true;
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify(buildJsonMessage(reply, index + 1)));
        };
        if (reply.delayMs) holdTimer = schedule(sendJson, reply.delayMs);
        else sendJson();
        return;
      }

      const events = buildSseEvents(reply, index + 1);
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      response.flushHeaders();

      if (reply.interrupt) {
        settled = true;
        notifyStreamStarted(index);
        const partial = events.slice(0, -2).join("");
        if (reply.interrupt === "disconnect") {
          response.write(partial);
          schedule(() => response.destroy(), 50);
          return;
        }
        const tail =
          reply.interrupt === "overload"
            ? sse("error", { type: "error", error: { type: "overloaded_error", message: "temporary overload" } })
            : "";
        response.end(partial + tail);
        return;
      }

      if (reply.holdAfterFirstChunkMs && events.length > 3) {
        const head = events.slice(0, 3).join("");
        const tail = events.slice(3).join("");
        response.write(head, () => notifyStreamStarted(index));
        holdTimer = schedule(() => {
          if (settled) return;
          settled = true;
          response.end(tail);
        }, reply.holdAfterFirstChunkMs);
        return;
      }

      const finishStream = () => {
        if (settled) return;
        settled = true;
        notifyStreamStarted(index);
        response.end(events.join(""));
      };
      if (reply.delayMs) holdTimer = schedule(finishStream, reply.delayMs);
      else finishStream();
    });
  };

  const server: Server = createServer(handleRequest);

  function waitWithTimeout<T>(
    label: string,
    timeoutMs: number,
    register: (resolve: (val: T) => void) => void,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        activeTimers.delete(timer);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`));
      }, timeoutMs);
      timer.unref();
      activeTimers.add(timer);
      register((val) => {
        clearTimeout(timer);
        activeTimers.delete(timer);
        resolve(val);
      });
    });
  }

  return {
    get baseURL() {
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    },
    exchanges,
    countRequests,
    remaining: () => queue.length,
    waitForRequest(index, timeoutMs = 10_000) {
      if (exchanges[index]) return Promise.resolve(exchanges[index]!);
      return waitWithTimeout(`request #${index + 1}`, timeoutMs, (resolve) => {
        const list = requestWaiters.get(index) ?? [];
        list.push(resolve);
        requestWaiters.set(index, list);
      });
    },
    waitForStreamStarted(index, timeoutMs = 10_000) {
      if (streamStarted.has(index)) return Promise.resolve();
      return waitWithTimeout(`stream start for request #${index + 1}`, timeoutMs, (resolve) => {
        const list = streamStartWaiters.get(index) ?? [];
        list.push(() => resolve(undefined));
        streamStartWaiters.set(index, list);
      });
    },
    waitForClientAbort(index, timeoutMs = 10_000) {
      if (clientAborted.has(index)) return Promise.resolve();
      return waitWithTimeout(`client abort for request #${index + 1}`, timeoutMs, (resolve) => {
        const list = clientAbortWaiters.get(index) ?? [];
        list.push(() => resolve(undefined));
        clientAbortWaiters.set(index, list);
      });
    },
    start: () => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)),
    close: () => {
      for (const timer of activeTimers) clearTimeout(timer);
      activeTimers.clear();
      server.closeAllConnections?.();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
