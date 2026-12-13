/**
 * What a session recorded, in memory, and who is told.
 *
 * Each session scope keeps its latest records (requests and decisions) in a
 * bounded journal, numbered in the order they were recorded, so a session
 * without a record file (no transcript, or one that could not be written)
 * can still be read. Listeners get `request_started`, `request_completed`,
 * and `decision` events as records are made; a listener that throws is
 * dropped from that event only.
 */

import { defineSessionState } from "../state/sessionScope.js";
import { debugLog } from "../utils/log.js";
import type { DecisionRecord } from "./decisionTypes.js";
import type { RequestTokenCount } from "./requestTrace.js";
import type { TraceEventBody, TraceRequestSummary } from "./traceView.js";

/** Entries kept per session; older ones are dropped first. */
export const JOURNAL_LIMIT = 1000;

export type JournalRecord =
  | { kind: "request"; record: TraceRequestSummary }
  | { kind: "decision"; record: DecisionRecord }
  | { kind: "token_count"; requestId: string; tokenCount: RequestTokenCount };

export interface JournalEntry {
  /** Position in the session's journal, from 1. */
  seq: number;
  value: JournalRecord;
}

export type TraceListener = (event: TraceEventBody) => void;

export interface JournalState {
  seq: number;
  entries: JournalEntry[];
  listeners: Set<TraceListener>;
}

const journalState = defineSessionState<JournalState>("traceJournal", () => ({
  seq: 0,
  entries: [],
  listeners: new Set(),
}));

/** The journal of the active session scope. */
export function sessionJournal(): JournalState {
  return journalState();
}

/** Keep `value` in the active scope's journal. */
export function addToJournal(value: JournalRecord, state: JournalState = journalState()): void {
  state.seq += 1;
  state.entries.push({ seq: state.seq, value });
  if (state.entries.length > JOURNAL_LIMIT) state.entries.splice(0, state.entries.length - JOURNAL_LIMIT);
}

/** Tell the scope's listeners. Never throws. */
export function publishTraceEvent(event: TraceEventBody, state: JournalState = journalState()): void {
  if (state.listeners.size === 0) return;
  for (const listener of [...state.listeners]) {
    try {
      listener(event);
    } catch (error) {
      debugLog("requestTrace", "listener_failed", { message: error instanceof Error ? error.message : String(error) });
    }
  }
}

/** Listen to the active scope's records; returns the unsubscribe function. */
export function subscribeToJournal(listener: TraceListener): () => void {
  const state = journalState();
  state.listeners.add(listener);
  return () => {
    state.listeners.delete(listener);
  };
}
