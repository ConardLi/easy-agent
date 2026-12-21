/**
 * Plain-text views of a session's request and decision records, shared by
 * `eagent trace` and the terminal `/trace` view. They read the pages the
 * SDK returns (`TracePage`) and nothing else.
 *
 * Every figure says where it comes from: token counts of the system prompt,
 * tools, and messages are the runtime's estimates; usage is what the
 * provider reported; a provider count is labelled as counted. A request
 * whose body is not in the record says why, and a page says what it could
 * not read (removed files, damaged lines, records that were never written).
 */

import type { DecisionRecord } from "./decisionTypes.js";
import type { TraceEntry, TracePage, TraceRequestSummary } from "./traceView.js";

/** One line of the timeline. */
export interface TraceRow {
  kind: TraceEntry["kind"];
  /** The request id, decision id, or (for a token count) the request it counts. */
  id: string;
  cursor: string;
  /** ISO 8601; absent for a token count. */
  time?: string;
  /** The request this record belongs under. */
  parentRequestId?: string;
  agent?: { id: string; type: string };
  /** `request main`, `decision permission`, `token count`. */
  label: string;
  /** What happened, in one line. */
  summary: string;
  /** Where the figures and the content stand: estimates, missing body, redaction. */
  notes: string[];
}

const number = (value: number) => value.toLocaleString("en-US");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The first eight characters of a generated id, as the timeline shows it; other ids in full. */
export const shortId = (id: string) => (UUID.test(id) ? id.slice(0, 8) : id);

/** `12:01:02.345` from an ISO time (UTC), so output does not depend on the local zone. */
export const clockOf = (iso: string | undefined) => (iso && iso.length >= 23 ? iso.slice(11, 23) : "            ");

function seconds(ms: number | undefined): string | undefined {
  if (ms === undefined) return undefined;
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}

function contentNote(entry: Extract<TraceEntry, { kind: "request" }>): string | undefined {
  switch (entry.contentStatus) {
    case "none":
      return "no body (recorded at summary)";
    case "skipped":
      return "no body (content budget spent)";
    case "incomplete":
      return "body incomplete (a content line is missing or cut)";
    case "omitted":
      return "body left out of this page (too large; read it with --request)";
    case "recorded":
      return "body recorded";
  }
}

function redactionNote(redaction: { redactions: number; omitted: number; truncated: number } | undefined) {
  if (!redaction) return undefined;
  const parts = [
    redaction.redactions && `${redaction.redactions} redacted`,
    redaction.omitted && `${redaction.omitted} left out`,
    redaction.truncated && `${redaction.truncated} cut`,
  ].filter(Boolean);
  return parts.length > 0 ? `content ${parts.join(", ")} before writing` : undefined;
}

const promptTokens = (request: TraceRequestSummary) =>
  request.system.tokens + request.tools.tokens + request.messages.tokens;

function usageText(request: TraceRequestSummary): string | undefined {
  const usage = request.result?.usage;
  if (!usage) return undefined;
  const cache = usage.cache_read_input_tokens ? `, ${number(usage.cache_read_input_tokens)} cached` : "";
  return `in ${number(usage.input_tokens)}${cache} / out ${number(usage.output_tokens)} tok`;
}

function requestRow(entry: Extract<TraceEntry, { kind: "request" }>): TraceRow {
  const { request } = entry;
  const result = request.result;
  const summary = [
    request.model.sent,
    usageText(request) ?? (result ? undefined : "no result"),
    seconds(result?.durationMs),
    result?.error ? `failed: ${result.error}` : result?.stopReason,
    result && result.retries.length > 0 ? `${result.retries.length} retries` : undefined,
  ].filter(Boolean);
  const notes = [
    `prompt ~${number(promptTokens(request))} tok (estimate)`,
    request.tokenCount?.status === "counted" ? `${number(request.tokenCount.total)} tok (provider count)` : undefined,
    contentNote(entry),
    redactionNote(entry.redaction),
  ].filter((note): note is string => Boolean(note));
  return {
    kind: "request",
    id: request.requestId,
    cursor: entry.cursor,
    time: request.startedAt,
    ...(request.parentRequestId ? { parentRequestId: request.parentRequestId } : {}),
    ...(request.agent ? { agent: request.agent } : {}),
    label: `request ${request.purpose}${request.role ? ` (${request.role})` : ""}`,
    summary: summary.join("  "),
    notes,
  };
}

/** What a decision decided, in a few words. */
export function decisionSummary(decision: DecisionRecord): string {
  switch (decision.kind) {
    case "permission": {
      const { detail } = decision;
      const via = detail.rule ? ` by rule ${JSON.stringify(detail.rule)}` : detail.step ? ` by ${detail.step}` : "";
      return `${detail.tool}: ${decision.outcome} (checked ${detail.checked}${via}, mode ${detail.mode})`;
    }
    case "hook": {
      const { detail } = decision;
      const exit = detail.exitCode !== undefined ? `, exit ${detail.exitCode}` : "";
      return `${detail.event}${detail.matcher ? `[${detail.matcher}]` : ""} ${detail.hookType} hook ${detail.hook}: ${decision.outcome}${exit}`;
    }
    case "compaction": {
      const { detail } = decision;
      const after = detail.messagesAfter !== undefined ? ` → ${detail.messagesAfter}` : "";
      const cleared = detail.clearedResults !== undefined ? `, ${detail.clearedResults} tool results cleared` : "";
      const dropped = detail.droppedForSummary ? `, ${detail.droppedForSummary} earliest left out of the summary` : "";
      return `${detail.trigger} by ${detail.strategy}: ${decision.outcome}, ${detail.messagesBefore}${after} messages, ~${number(detail.tokensBefore)} tok (estimate) over ${number(detail.threshold)}${cleared}${dropped}`;
    }
    case "model_route": {
      const { detail } = decision;
      return `${detail.role}: ${decision.outcome} from ${detail.chosen}${detail.model ? ` (${detail.model})` : ""}`;
    }
    case "tool_search": {
      const { detail } = decision;
      return `${detail.mode}: loaded ${detail.loaded.length > 0 ? detail.loaded.join(", ") : "nothing"} of ${detail.deferredTools} deferred`;
    }
    case "skill": {
      const { detail } = decision;
      return `${detail.skill}: ${detail.action} via ${detail.via}${detail.mode ? ` (${detail.mode})` : ""}`;
    }
    case "subagent": {
      const { detail } = decision;
      const narrowed = detail.narrowed.length > 0 ? `, ${detail.narrowed.length} limited by the parent` : "";
      return `${detail.name} (${detail.source}) ${detail.run}, Agent ${detail.harness.name}, ${detail.model}, ${detail.tools.length} tools${narrowed}`;
    }
  }
}

function decisionRow(entry: Extract<TraceEntry, { kind: "decision" }>): TraceRow {
  const { decision } = entry;
  const notes = [
    decision.durationMs !== undefined ? seconds(decision.durationMs) : undefined,
    decision.reason ? `reason: ${decision.reason}` : undefined,
    decision.error ? `error: ${decision.error}` : undefined,
  ].filter((note): note is string => Boolean(note));
  return {
    kind: "decision",
    id: decision.decisionId,
    cursor: entry.cursor,
    time: decision.time,
    ...(decision.parentRequestId ? { parentRequestId: decision.parentRequestId } : {}),
    ...(decision.agent ? { agent: decision.agent } : {}),
    label: `decision ${decision.kind}`,
    summary: `${decisionSummary(decision)}  [${decision.source}]`,
    notes,
  };
}

/** The timeline line of a record. */
export function traceRow(entry: TraceEntry): TraceRow {
  if (entry.kind === "request") return requestRow(entry);
  if (entry.kind === "decision") return decisionRow(entry);
  const count = entry.tokenCount;
  return {
    kind: "token_count",
    id: entry.requestId,
    cursor: entry.cursor,
    parentRequestId: entry.requestId,
    label: "token count",
    summary:
      count.status === "counted"
        ? `${number(count.total)} tok (provider count): system ${number(count.system)}, tools ${number(count.tools)}, messages ${number(count.messages)}`
        : `not counted (${count.status})`,
    notes: [],
  };
}

/**
 * How deep each row sits: a record whose parent request came earlier in the
 * list goes one level under it; everything else starts at 0.
 */
export function traceRowDepths(rows: readonly TraceRow[]): number[] {
  const depth = new Map<string, number>();
  return rows.map((row) => {
    const level = row.parentRequestId !== undefined ? (depth.get(row.parentRequestId) ?? -1) + 1 : 0;
    if (row.kind === "request") depth.set(row.id, level);
    return level;
  });
}

/** The first line of a row at a depth: time, id, kind, sub-agent, and what happened. */
export function traceRowLine(row: TraceRow, depth: number): string {
  const indent = "  ".repeat(Math.min(depth, 6));
  const agent = row.agent ? ` <${row.agent.type} ${shortId(row.agent.id)}>` : "";
  const parent = row.parentRequestId && depth === 0 ? ` ↳ ${shortId(row.parentRequestId)}` : "";
  return `${clockOf(row.time)}  ${indent}${shortId(row.id)}  ${row.label}${agent}${parent}  ${row.summary}`;
}

/**
 * The timeline: one line per record, records that belong to a request on
 * this page indented under it, and a second line of notes.
 */
export function formatTraceRows(rows: readonly TraceRow[]): string[] {
  const depths = traceRowDepths(rows);
  const lines: string[] = [];
  rows.forEach((row, index) => {
    const depth = depths[index]!;
    lines.push(traceRowLine(row, depth));
    const indent = "  ".repeat(Math.min(depth, 6));
    if (row.notes.length > 0) lines.push(`${" ".repeat(14)}${indent}          ${row.notes.join("; ")}`);
  });
  return lines;
}

/** What a page could not read or show. */
export function tracePageNotes(page: TracePage): string[] {
  const notes: string[] = [];
  if (page.missing) {
    // An open session knows its level; a saved one leaves both causes open.
    notes.push(
      page.level === "off"
        ? "Nothing is recorded: trace.level is off."
        : page.level
          ? "No record file yet: no request or decision has been recorded."
          : "No record file: nothing was recorded (trace.level off), or the file was removed by cleanup (cleanupPeriodDays).",
    );
  }
  if (page.source === "memory") notes.push("Read from memory: this session keeps no record file.");
  if (page.missed) notes.push(`${number(page.missed)} records were dropped from memory before they were read.`);
  if (page.skippedLines) notes.push(`${number(page.skippedLines)} damaged lines skipped.`);
  if (page.dropped) notes.push(`${number(page.dropped)} records could not be written (too many were waiting).`);
  if (page.writeErrors && (page.writeErrors.dropped || page.writeErrors.failedWrites)) {
    const error = page.writeErrors.lastError ? `: ${page.writeErrors.lastError}` : "";
    notes.push(
      `${number(page.writeErrors.dropped)} records dropped and ${number(page.writeErrors.failedWrites)} writes failed since the session opened${error}.`,
    );
  }
  if (page.incompleteTail) notes.push("The file ends in a record still being written or cut short.");
  return notes;
}

const LEGEND =
  "Token figures marked (estimate) are the runtime's estimates; in/out usage and (provider count) are the provider's.";

/** A page of the timeline, its notes, and how to read on. */
export function formatTraceTimeline(page: TracePage, options: { more?: string } = {}): string {
  const lines = [`Session ${page.sessionId}${page.level ? ` (trace.level ${page.level})` : ""}`];
  const rows = page.entries.map(traceRow);
  if (rows.length === 0) lines.push("", "No records.");
  else lines.push("", ...formatTraceRows(rows), "", LEGEND);
  const notes = tracePageNotes(page);
  if (notes.length > 0) lines.push("", ...notes);
  if (page.hasMore && options.more) lines.push("", options.more);
  return lines.join("\n");
}

const json = (value: unknown) => JSON.stringify(value);

/** Every field of a request, with where each figure comes from. */
export function formatRequestDetail(entry: Extract<TraceEntry, { kind: "request" }>): string[] {
  const { request } = entry;
  const lines = [
    `Request ${request.requestId}`,
    `  purpose     ${request.purpose}${request.role ? ` (role ${request.role})` : ""}`,
    `  started     ${request.startedAt}`,
  ];
  if (request.parentRequestId) lines.push(`  parent      ${request.parentRequestId}`);
  if (request.turnId) lines.push(`  turn        ${request.turnId}`);
  if (request.agent) lines.push(`  sub-agent   ${request.agent.type} ${request.agent.id}`);
  lines.push(
    `  model       ${request.model.sent}${request.model.requested && request.model.requested !== request.model.sent ? ` (asked for ${request.model.requested})` : ""} over ${request.protocol}`,
  );
  const params = request.params;
  lines.push(
    `  params      max_tokens ${params.maxTokens}${params.effort ? `, effort ${params.effort}` : ""}${params.thinking !== undefined ? `, thinking ${json(params.thinking)}` : ""}${params.toolChoice ? `, tool_choice ${params.toolChoice}` : ""}, cache markers ${params.cacheMarkers}${params.betas.length > 0 ? `, betas ${params.betas.join(",")}` : ""}`,
  );
  lines.push("  sizes (token figures are estimates)");
  lines.push(
    `    system    ${number(request.system.bytes)} B  ~${number(request.system.tokens)} tok  ${request.system.hash}`,
  );
  lines.push(
    `    tools     ${number(request.tools.bytes)} B  ~${number(request.tools.tokens)} tok  ${request.tools.count} tools  ${request.tools.hash}`,
  );
  lines.push(
    `    messages  ${number(request.messages.bytes)} B  ~${number(request.messages.tokens)} tok  ${request.messages.count} messages  ${request.messages.hash}`,
  );
  for (const [source, part] of Object.entries(request.messages.bySource)) {
    if (part)
      lines.push(`      ${source.padEnd(16)} ${part.count} × ${number(part.bytes)} B  ~${number(part.tokens)} tok`);
  }
  if (request.wireBytes !== undefined) lines.push(`    sent      ${number(request.wireBytes)} B on the wire`);
  else if (request.bodyBytes !== undefined) lines.push(`    sent      ${number(request.bodyBytes)} B body`);
  const count = request.tokenCount;
  if (count?.status === "counted") {
    lines.push(
      `  provider count  ${number(count.total)} tok: system ${number(count.system)}, tools ${number(count.tools)}, messages ${number(count.messages)}`,
    );
  } else if (count) lines.push(`  provider count  ${count.status}`);
  const result = request.result;
  if (result) {
    lines.push(
      `  result      ${result.error ? `failed (${result.error})` : result.stopReason}, ${seconds(result.durationMs)}${result.firstEventMs !== undefined ? `, first event ${seconds(result.firstEventMs)}` : ""}, ${result.attempts} attempt${result.attempts === 1 ? "" : "s"}`,
    );
    lines.push(`  usage       ${usageText(request)} (provider)`);
    for (const retry of result.retries) {
      lines.push(`  retry       #${retry.attempt} ${retry.category} after ${seconds(retry.delayMs)}`);
    }
  } else lines.push("  result      none recorded (the request did not finish, or its record was cut)");
  lines.push(`  body        ${contentNote(entry)}`);
  const redaction = redactionNote(entry.redaction);
  if (redaction) lines.push(`  redaction   ${redaction}`);
  if (entry.content) {
    const content = entry.content;
    lines.push(`  body hash   ${content.bodyHash} (of the body sent, before redaction)`);
    if (content.endpoint) lines.push(`  endpoint    ${content.endpoint}`);
    if (content.headers) lines.push(`  headers     ${json(content.headers)}`);
    lines.push(
      content.body === null
        ? "  body        does not rebuild (a content line is missing or cut)"
        : `  body (redacted)\n${indentBlock(JSON.stringify(content.body, null, 2), 4)}`,
    );
    if (content.output === null) lines.push("  output      missing or cut");
    else if (content.output) lines.push(`  output\n${indentBlock(JSON.stringify(content.output, null, 2), 4)}`);
    if (content.events === null) lines.push("  stream      missing or cut");
    else if (content.events) {
      lines.push(`  stream      ${content.events.length} events${content.eventsTruncated ? " (cut)" : ""}`);
    }
  }
  return lines;
}

/** Every field of a decision. */
export function formatDecisionDetail(decision: DecisionRecord): string[] {
  const lines = [
    `Decision ${decision.decisionId}`,
    `  kind        ${decision.kind}`,
    `  source      ${decision.source}`,
    `  time        ${decision.time}`,
    `  outcome     ${decision.outcome}`,
  ];
  if (decision.parentRequestId) lines.push(`  parent      ${decision.parentRequestId}`);
  if (decision.requestId) lines.push(`  made        ${decision.requestId}`);
  if (decision.turnId) lines.push(`  turn        ${decision.turnId}`);
  if (decision.agent) lines.push(`  sub-agent   ${decision.agent.type} ${decision.agent.id}`);
  if (decision.toolUseId) lines.push(`  tool use    ${decision.toolUseId}`);
  if (decision.reason) lines.push(`  reason      ${decision.reason}`);
  if (decision.error) lines.push(`  error       ${decision.error}`);
  if (decision.durationMs !== undefined) lines.push(`  duration    ${seconds(decision.durationMs)}`);
  if (decision.input) {
    lines.push(
      `  input       ${number(decision.input.bytes)} B ${decision.input.hash}${decision.input.keys ? ` fields ${decision.input.keys.join(", ")}` : ""} (text not recorded)`,
    );
  }
  lines.push(`  detail\n${indentBlock(JSON.stringify(decision.detail, null, 2), 4)}`);
  return lines;
}

/** A request with everything that names it: the page a `requestId` query returns. */
export function formatRequestPage(page: TracePage, requestId: string): string {
  const own = page.entries.find(
    (entry): entry is Extract<TraceEntry, { kind: "request" }> =>
      entry.kind === "request" && entry.request.requestId === requestId,
  );
  const lines: string[] = own
    ? formatRequestDetail(own)
    : [`Request ${requestId}`, "  Its own record is not in the file (it was not written, or it was cut)."];
  const related = page.entries.filter((entry) => entry !== own && entry.kind !== "token_count");
  if (related.length > 0) {
    lines.push("", "Led to:", ...formatTraceRows(related.map(traceRow)));
    for (const entry of related) {
      if (entry.kind === "decision") lines.push("", ...formatDecisionDetail(entry.decision));
    }
  }
  const notes = tracePageNotes(page);
  if (notes.length > 0) lines.push("", ...notes);
  return lines.join("\n");
}

function indentBlock(text: string, spaces: number): string {
  const pad = " ".repeat(spaces);
  return text
    .split("\n")
    .map((line) => pad + line)
    .join("\n");
}
