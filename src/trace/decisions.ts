/**
 * Recording decisions where they are made.
 *
 * `recordDecision()` fills the envelope (id, time, session, the request the
 * current work belongs to, its turn and sub-agent), keeps the record in the
 * session's journal, appends it to the session's record file, and tells the
 * session's trace listeners. It never throws and never waits: a failure to
 * build or write a record leaves the decision as it was. Nothing is recorded
 * while `trace.level` is `off` or while requests are rendered.
 */

import { createHash, randomUUID } from "node:crypto";
import { debugLog } from "../utils/log.js";
import type { DecisionFields, DecisionKind, DecisionRecord, InputSummary } from "./decisionTypes.js";
import { addToJournal, publishTraceEvent } from "./journal.js";
import { renderingRequests } from "./requestRender.js";
import { currentRequestFrame, currentTraceSink, traceLevel } from "./requestTrace.js";
import { appendTraceLine } from "./traceStore.js";

const digest = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 16);

/** Describe a value by size, hash, and field names, never its text. */
export function summarizeInput(value: unknown): InputSummary {
  const json = JSON.stringify(value) ?? "null";
  return {
    bytes: Buffer.byteLength(json),
    hash: digest(json),
    ...(value && typeof value === "object" && !Array.isArray(value) ? { keys: Object.keys(value).sort() } : {}),
  };
}

/** Whether decisions are recorded for the current work. */
export function recordingDecisions(): boolean {
  try {
    return !renderingRequests() && traceLevel() !== "off";
  } catch {
    return false;
  }
}

/**
 * Record a decision. `fields` runs only when decisions are recorded; what it
 * returns is copied, so callers may pass live objects.
 */
export function recordDecision<K extends DecisionKind>(kind: K, fields: () => DecisionFields<K>): string | undefined {
  try {
    if (!recordingDecisions()) return undefined;
    const frame = currentRequestFrame();
    const sink = currentTraceSink();
    const { parentRequestId, turnId, agent, ...rest } = fields() as DecisionFields;
    const sessionId = sink?.sessionId();
    const resolvedParent = parentRequestId ?? frame?.requestId;
    const resolvedTurn = turnId ?? frame?.turnId ?? sink?.turnId() ?? undefined;
    const resolvedAgent = agent ?? frame?.agent;
    const record = structuredClone({
      decisionId: randomUUID(),
      kind,
      time: new Date().toISOString(),
      ...(sessionId ? { sessionId } : {}),
      ...(resolvedParent ? { parentRequestId: resolvedParent } : {}),
      ...(resolvedTurn ? { turnId: resolvedTurn } : {}),
      ...(resolvedAgent ? { agent: { id: resolvedAgent.id, type: resolvedAgent.type } } : {}),
      ...rest,
    }) as DecisionRecord;
    addToJournal({ kind: "decision", record });
    if (sink?.persist && sessionId) {
      appendTraceLine({ cwd: sink.cwd, sessionId }, () => ({ type: "decision", ...record }));
    }
    publishTraceEvent({ type: "decision", decision: record });
    return record.decisionId;
  } catch (error) {
    debugLog("requestTrace", "decision_failed", {
      kind,
      message: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}
