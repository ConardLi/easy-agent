/**
 * The timeline of a session's requests and decisions, read page by page
 * through `session/trace`. Every read belongs to one session and one filter:
 * an answer that arrives after the filter changed, the read was cancelled,
 * or another read started is dropped, and an answer is only ever stored
 * under the session it was asked for.
 */

import { create } from "zustand";
import type { RequestStartedInfo, TraceEntry, TracePage, TraceQuery } from "../../shared/agent";
import { agent, describeError } from "../agent/client";
import { EMPTY_NOTES, entryId, mergeNotes, type PageNotes, queryOf, type TimelineFilter, type TimelineScreen } from "../features/timeline/model";
import { desktop } from "../lib/desktop";

export interface TimelineSlot {
  workspaceId: string;
  sessionId: string;
  filter: TimelineFilter;
  entries: TraceEntry[];
  /** Where to read on from; also when everything is read, to pick up new records. */
  cursor?: string;
  hasMore: boolean;
  notes: PageNotes;
  /** The first page: not read yet, being read, read, failed, or cancelled before it came. */
  status: "loading" | "ready" | "error" | "cancelled";
  error?: string;
  /** The next page. */
  more: "idle" | "loading" | "error";
  moreError?: string;
  /** Requests that went out and have not finished; they get a record when they do. */
  inflight: RequestStartedInfo[];
  /** The records opened on top of the list, kept while the panel shows another tab. */
  screens: TimelineScreen[];
  /** The list row the keyboard is on. */
  active: number;
}

export interface RequestDetail {
  status: "loading" | "ready" | "error";
  page?: TracePage;
  error?: string;
  /** The request read again with its content. */
  content?: { status: "loading" | "ready" | "error"; page?: TracePage; error?: string };
}

interface TimelineStore {
  slots: Record<string, TimelineSlot>;
  details: Record<string, RequestDetail>;
}

export const useTimeline = create<TimelineStore>()(() => ({ slots: {}, details: {} }));

export const slotKey = (workspaceId: string, sessionId: string) => `${workspaceId}\0${sessionId}`;
const detailKey = (workspaceId: string, sessionId: string, requestId: string) => `${slotKey(workspaceId, sessionId)}\0${requestId}`;

/** Bumped by every read that replaces the slot's entries, and by a cancel. */
const generations = new Map<string, number>();
const detailVersions = new Map<string, number>();
const contentVersions = new Map<string, number>();
const tails = new Map<string, { running: boolean; again: boolean; timer?: ReturnType<typeof setTimeout> }>();
let subscribed = false;

function bump(key: string): number {
  const next = (generations.get(key) ?? 0) + 1;
  generations.set(key, next);
  return next;
}

function patch(key: string, change: (slot: TimelineSlot) => Partial<TimelineSlot>): void {
  useTimeline.setState((s) => {
    const slot = s.slots[key];
    return slot ? { slots: { ...s.slots, [key]: { ...slot, ...change(slot) } } } : {};
  });
}

function read(slot: Pick<TimelineSlot, "workspaceId" | "sessionId" | "filter">, extra: Omit<TraceQuery, "signal"> = {}): Promise<TracePage> {
  return agent.call(slot.workspaceId, "session/trace", { sessionId: slot.sessionId, ...queryOf(slot.filter), ...extra });
}

/** Requests started and not finished, per session, whether or not its timeline is open. */
const inflight = new Map<string, Map<string, RequestStartedInfo>>();

const inflightOf = (key: string) => [...(inflight.get(key)?.values() ?? [])];

function subscribe(): void {
  if (subscribed) return;
  subscribed = true;
  desktop.agent.onTraceEvent(({ workspaceId, event }) => {
    const key = slotKey(workspaceId, event.sessionId);
    if (event.type === "request_started") {
      const requests = inflight.get(key) ?? new Map<string, RequestStartedInfo>();
      requests.set(event.request.requestId, event.request);
      inflight.set(key, requests);
    } else if (event.type === "request_completed") {
      inflight.get(key)?.delete(event.request.requestId);
    }
    if (!useTimeline.getState().slots[key]) return;
    patch(key, () => ({ inflight: inflightOf(key) }));
    if (event.type !== "request_started") scheduleTail(key);
  });
}

/** Start following requests as they go out; called once the app starts. */
export function followTrace(): void {
  subscribe();
}

/** Show a session's timeline, reading its first page unless it is already there. */
export function openTimeline(workspaceId: string, sessionId: string): void {
  subscribe();
  const key = slotKey(workspaceId, sessionId);
  const slot = useTimeline.getState().slots[key];
  if (slot && slot.status !== "error" && slot.status !== "cancelled") return;
  void reload(workspaceId, sessionId, slot?.filter ?? { kind: "all" });
}

/** Read the first page again, with a new filter or the same one. */
export async function reload(workspaceId: string, sessionId: string, filter: TimelineFilter): Promise<void> {
  subscribe();
  const key = slotKey(workspaceId, sessionId);
  const generation = bump(key);
  useTimeline.setState((s) => ({
    slots: {
      ...s.slots,
      [key]: {
        workspaceId,
        sessionId,
        filter,
        entries: [],
        hasMore: false,
        notes: EMPTY_NOTES,
        status: "loading",
        more: "idle",
        inflight: inflightOf(key),
        screens: [],
        active: 0,
      },
    },
  }));
  try {
    const page = await read({ workspaceId, sessionId, filter });
    if (generations.get(key) !== generation) return;
    patch(key, () => ({
      entries: page.entries,
      cursor: page.cursor,
      hasMore: page.hasMore,
      notes: mergeNotes(EMPTY_NOTES, page),
      status: "ready",
      error: undefined,
    }));
  } catch (error) {
    if (generations.get(key) !== generation) return;
    patch(key, () => ({ status: "error", error: describeError(error) }));
  }
}

export function openScreen(workspaceId: string, sessionId: string, screen: TimelineScreen): void {
  patch(slotKey(workspaceId, sessionId), (slot) => ({ screens: [...slot.screens, screen] }));
}

export function closeScreen(workspaceId: string, sessionId: string): void {
  patch(slotKey(workspaceId, sessionId), (slot) => ({ screens: slot.screens.slice(0, -1) }));
}

export function setActiveRow(workspaceId: string, sessionId: string, active: number): void {
  patch(slotKey(workspaceId, sessionId), () => ({ active }));
}

/** Stop waiting for the read in progress; its answer is dropped when it comes. */
export function cancelRead(workspaceId: string, sessionId: string): void {
  const key = slotKey(workspaceId, sessionId);
  bump(key);
  patch(key, (slot) => (slot.status === "loading" ? { status: "cancelled" } : slot.more === "loading" ? { more: "idle" } : {}));
}

export async function loadMore(workspaceId: string, sessionId: string): Promise<void> {
  const key = slotKey(workspaceId, sessionId);
  const slot = useTimeline.getState().slots[key];
  if (slot?.status !== "ready" || !slot.hasMore || slot.more === "loading") return;
  const generation = generations.get(key);
  patch(key, () => ({ more: "loading", moreError: undefined }));
  try {
    const page = await read(slot, slot.cursor ? { cursor: slot.cursor } : {});
    if (generations.get(key) !== generation) return;
    patch(key, (s) => ({ ...appended(s, page), more: "idle" }));
  } catch (error) {
    if (generations.get(key) !== generation) return;
    patch(key, () => ({ more: "error", moreError: describeError(error) }));
  }
}

function appended(slot: TimelineSlot, page: TracePage): Partial<TimelineSlot> {
  const seen = new Set(slot.entries.map(entryId));
  return {
    entries: [...slot.entries, ...page.entries.filter((entry) => !seen.has(entryId(entry)))],
    cursor: page.cursor,
    hasMore: page.hasMore,
    notes: mergeNotes(slot.notes, page),
  };
}

/** New records came: read on from the last cursor once everything before it is shown. */
function scheduleTail(key: string): void {
  const tail = tails.get(key) ?? { running: false, again: false };
  tails.set(key, tail);
  if (tail.running) {
    tail.again = true;
    return;
  }
  clearTimeout(tail.timer);
  tail.timer = setTimeout(() => void runTail(key), 150);
}

async function runTail(key: string): Promise<void> {
  const tail = tails.get(key);
  const slot = useTimeline.getState().slots[key];
  if (!tail || !slot || slot.status !== "ready" || slot.hasMore || slot.more === "loading") return;
  const generation = generations.get(key);
  tail.running = true;
  tail.again = false;
  try {
    const page = await read(slot, slot.cursor ? { cursor: slot.cursor } : {});
    if (generations.get(key) === generation) patch(key, (s) => appended(s, page));
  } catch {
    // The next record or a refresh reads again; a failed read-on leaves what is shown.
  } finally {
    tail.running = false;
    if (tail.again) scheduleTail(key);
  }
}

/** One request with the records that name it as their parent and its token count. */
export async function loadRequest(workspaceId: string, sessionId: string, requestId: string): Promise<void> {
  const key = detailKey(workspaceId, sessionId, requestId);
  const version = (detailVersions.get(key) ?? 0) + 1;
  detailVersions.set(key, version);
  useTimeline.setState((s) => ({ details: { ...s.details, [key]: { ...s.details[key], status: "loading", error: undefined } } }));
  try {
    const page = await agent.call(workspaceId, "session/trace", { sessionId, requestId, limit: 500 });
    if (detailVersions.get(key) !== version) return;
    useTimeline.setState((s) => ({ details: { ...s.details, [key]: { ...s.details[key], status: "ready", page } } }));
  } catch (error) {
    if (detailVersions.get(key) !== version) return;
    useTimeline.setState((s) => ({ details: { ...s.details, [key]: { ...s.details[key], status: "error", error: describeError(error) } } }));
  }
}

/** The request's body, output, and stream events as recorded; `large` allows a page up to 8 MiB. */
export async function loadContent(workspaceId: string, sessionId: string, requestId: string, large = false): Promise<void> {
  const key = detailKey(workspaceId, sessionId, requestId);
  const version = (contentVersions.get(key) ?? 0) + 1;
  contentVersions.set(key, version);
  const set = (content: RequestDetail["content"]) =>
    useTimeline.setState((s) => {
      const detail = s.details[key] ?? { status: "loading" };
      return { details: { ...s.details, [key]: { ...detail, content } } };
    });
  set({ status: "loading" });
  try {
    const page = await agent.call(workspaceId, "session/trace", {
      sessionId,
      requestId,
      kinds: ["request"],
      content: true,
      limit: 1,
      ...(large ? { maxBytes: 8 * 1024 * 1024 } : {}),
    });
    if (contentVersions.get(key) !== version) return;
    set({ status: "ready", page });
  } catch (error) {
    if (contentVersions.get(key) !== version) return;
    set({ status: "error", error: describeError(error) });
  }
}

export function hideContent(workspaceId: string, sessionId: string, requestId: string): void {
  const key = detailKey(workspaceId, sessionId, requestId);
  contentVersions.set(key, (contentVersions.get(key) ?? 0) + 1);
  useTimeline.setState((s) => {
    const detail = s.details[key];
    if (!detail) return {};
    const { content: _content, ...rest } = detail;
    return { details: { ...s.details, [key]: rest } };
  });
}

export const useRequestDetail = (workspaceId: string, sessionId: string, requestId: string) =>
  useTimeline((s) => s.details[detailKey(workspaceId, sessionId, requestId)]);
