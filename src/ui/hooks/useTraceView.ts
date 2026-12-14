/**
 * The `/trace` view: the current session's request and decision records,
 * read through `AgentSession.getTrace()` a page at a time.
 *
 * The view only reads. It never sends anything to the session, so nothing it
 * shows reaches the model, the conversation, or the token budget. Pages load
 * as the selection nears the end of what is loaded; while the session works,
 * `subscribeTrace()` tells the view to read on from its last cursor, so
 * records finished during a turn appear as they are written. Every read is
 * tied to the session it was made for: when `/resume` switches the session,
 * the view starts over and drops answers for the previous one.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { useInput } from "ink";
import type { AgentSession } from "../../sdk/index.js";
import {
  formatDecisionDetail,
  formatRequestPage,
  type TraceRow,
  traceRow,
  traceRowDepths,
  tracePageNotes,
} from "../../trace/traceFormat.js";
import type { TraceEntry, TracePage } from "../../trace/traceView.js";

/** Records per read. */
export const TRACE_PAGE_SIZE = 100;
/** Read the next page when the selection comes this close to the end. */
const PREFETCH_ROWS = 5;
/** Coalesce record events into one read. */
const READ_ON_DELAY_MS = 120;

export interface TraceDetail {
  title: string;
  lines: string[];
  scroll: number;
  loading: boolean;
  error?: string;
}

export interface TraceViewState {
  sessionId: string | null;
  entries: TraceEntry[];
  rows: TraceRow[];
  depths: number[];
  index: number;
  /** First row shown. */
  top: number;
  hasMore: boolean;
  loading: boolean;
  error?: string;
  /** What the pages could not read (no file, damaged lines, ...). */
  notes: string[];
  level?: string;
  source?: "file" | "memory";
  detail: TraceDetail | null;
}

interface UseTraceViewOptions {
  open: boolean;
  /** False while a dialog the turn waits on is shown instead; the view keeps its place. */
  active?: boolean;
  session: AgentSession | null;
  /** Rows of the list, and of a detail page. */
  viewportHeight: number;
  onClose: () => void;
}

const EMPTY: Omit<TraceViewState, "sessionId"> = {
  entries: [],
  rows: [],
  depths: [],
  index: 0,
  top: 0,
  hasMore: false,
  loading: false,
  notes: [],
  detail: null,
};

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Notes of the pages read so far: counts added up, the latest state of the rest. */
function mergeNotes(previous: string[], page: TracePage, first: boolean): string[] {
  const next = tracePageNotes(page);
  if (first) return next;
  // The file-level notes (missing, memory, write errors, tail) describe the
  // file now; damaged lines and dropped records add up page by page.
  const additive = /^\d[\d,]* (?:damaged lines skipped|records could not be written)/;
  const kept = previous.filter((note) => additive.test(note));
  return [...kept, ...next.filter((note) => !additive.test(note) || !kept.includes(note))];
}

export function useTraceView({
  open,
  active = true,
  session,
  viewportHeight,
  onClose,
}: UseTraceViewOptions): TraceViewState {
  const [state, setState] = useState<TraceViewState>({ sessionId: null, ...EMPTY });
  const stateRef = useRef(state);
  stateRef.current = state;
  // Bumped whenever the view starts over; an answer for an older generation is dropped.
  const generation = useRef(0);
  const cursorRef = useRef<string | undefined>(undefined);
  const readingRef = useRef(false);
  const readAgainRef = useRef(false);

  const sessionId = open ? (session?.id ?? null) : null;

  /** Read the page after the last cursor and append it. */
  const readOn = useCallback(async () => {
    if (!session) return;
    if (readingRef.current) {
      readAgainRef.current = true;
      return;
    }
    const gen = generation.current;
    const first = cursorRef.current === undefined;
    readingRef.current = true;
    setState((prev) => ({ ...prev, loading: true }));
    try {
      const page = await session.getTrace({
        limit: TRACE_PAGE_SIZE,
        ...(cursorRef.current !== undefined ? { cursor: cursorRef.current } : {}),
      });
      if (gen !== generation.current || page.sessionId !== session.id) return;
      cursorRef.current = page.cursor;
      setState((prev) => {
        const entries = [...prev.entries, ...page.entries];
        const rows = [...prev.rows, ...page.entries.map(traceRow)];
        return {
          ...prev,
          entries,
          rows,
          depths: traceRowDepths(rows),
          hasMore: page.hasMore,
          loading: false,
          error: undefined,
          notes: mergeNotes(prev.notes, page, first),
          ...(page.level ? { level: page.level } : {}),
          source: page.source,
        };
      });
    } catch (error) {
      if (gen !== generation.current) return;
      setState((prev) => ({ ...prev, loading: false, error: message(error) }));
    } finally {
      if (gen === generation.current) {
        readingRef.current = false;
        if (readAgainRef.current) {
          readAgainRef.current = false;
          void readOn();
        }
      }
    }
  }, [session]);

  // Opening, or a session switch while open, starts over.
  useEffect(() => {
    generation.current += 1;
    cursorRef.current = undefined;
    readingRef.current = false;
    readAgainRef.current = false;
    setState({ sessionId, ...EMPTY });
    if (sessionId) void readOn();
  }, [sessionId, readOn]);

  // Records written while the view is open: read on once the loaded pages reach the end.
  useEffect(() => {
    if (!open || !session) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const stop = session.subscribeTrace(() => {
      if (timer || stateRef.current.hasMore) return;
      timer = setTimeout(() => {
        timer = null;
        void readOn();
      }, READ_ON_DELAY_MS);
    });
    return () => {
      stop();
      if (timer) clearTimeout(timer);
    };
  }, [open, session, readOn]);

  const select = useCallback(
    (next: number) => {
      setState((prev) => {
        if (prev.rows.length === 0) return prev;
        const index = Math.max(0, Math.min(prev.rows.length - 1, next));
        const height = Math.max(1, viewportHeight);
        const top = index < prev.top ? index : index >= prev.top + height ? index - height + 1 : prev.top;
        return { ...prev, index, top };
      });
    },
    [viewportHeight],
  );

  // Read the next page as the selection nears the end of what is loaded.
  useEffect(() => {
    if (!open || !state.hasMore || state.loading) return;
    if (state.index >= state.rows.length - PREFETCH_ROWS) void readOn();
  }, [open, state.index, state.rows.length, state.hasMore, state.loading, readOn]);

  /** Open the selected record: a request with what it led to (read now), or a decision. */
  const openDetail = useCallback(async () => {
    const current = stateRef.current;
    const entry = current.entries[current.index];
    if (!entry || !session) return;
    if (entry.kind === "decision") {
      setState((prev) => ({
        ...prev,
        detail: {
          title: `decision ${entry.decision.kind}`,
          lines: formatDecisionDetail(entry.decision),
          scroll: 0,
          loading: false,
        },
      }));
      return;
    }
    const requestId = entry.kind === "request" ? entry.request.requestId : entry.requestId;
    const gen = generation.current;
    setState((prev) => ({ ...prev, detail: { title: `request ${requestId}`, lines: [], scroll: 0, loading: true } }));
    try {
      const entries: TraceEntry[] = [];
      let cursor: string | undefined;
      let page: TracePage;
      do {
        page = await session.getTrace({ requestId, limit: TRACE_PAGE_SIZE, ...(cursor ? { cursor } : {}) });
        entries.push(...page.entries);
        cursor = page.cursor;
      } while (page.hasMore);
      if (gen !== generation.current) return;
      const lines = formatRequestPage({ ...page, entries }, requestId).split("\n");
      setState((prev) =>
        prev.detail?.title === `request ${requestId}`
          ? { ...prev, detail: { ...prev.detail, lines, loading: false } }
          : prev,
      );
    } catch (error) {
      if (gen !== generation.current) return;
      setState((prev) =>
        prev.detail ? { ...prev, detail: { ...prev.detail, loading: false, error: message(error) } } : prev,
      );
    }
  }, [session]);

  const scrollDetail = useCallback(
    (delta: number | "top" | "bottom") => {
      setState((prev) => {
        if (!prev.detail) return prev;
        const max = Math.max(0, prev.detail.lines.length - Math.max(1, viewportHeight));
        const scroll =
          delta === "top" ? 0 : delta === "bottom" ? max : Math.max(0, Math.min(max, prev.detail.scroll + delta));
        return { ...prev, detail: { ...prev.detail, scroll } };
      });
    },
    [viewportHeight],
  );

  useInput(
    (input, key) => {
      const page = Math.max(1, viewportHeight - 1);
      if (stateRef.current.detail) {
        if (key.escape || key.leftArrow || key.backspace || key.delete || input === "q") {
          setState((prev) => ({ ...prev, detail: null }));
        } else if (key.upArrow || input === "k") scrollDetail(-1);
        else if (key.downArrow || input === "j") scrollDetail(1);
        else if (key.pageUp) scrollDetail(-page);
        else if (key.pageDown || input === " ") scrollDetail(page);
        else if (input === "g") scrollDetail("top");
        else if (input === "G") scrollDetail("bottom");
        return;
      }
      const { index } = stateRef.current;
      if (key.escape || input === "q") onClose();
      else if (key.upArrow || input === "k") select(index - 1);
      else if (key.downArrow || input === "j") select(index + 1);
      else if (key.pageUp) select(index - page);
      else if (key.pageDown || input === " ") select(index + page);
      else if (input === "g") select(0);
      else if (input === "G") select(stateRef.current.rows.length - 1);
      else if (key.return || key.rightArrow) void openDetail();
      else if (input === "r") {
        generation.current += 1;
        cursorRef.current = undefined;
        readingRef.current = false;
        setState({ sessionId: stateRef.current.sessionId, ...EMPTY });
        void readOn();
      }
    },
    { isActive: open && active },
  );

  return state;
}
