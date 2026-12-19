/**
 * Messages written while the Agent is working. Each session keeps its own
 * list; the first one goes out once the session is idle and nothing waits on
 * the user, then the next after that turn, so they run in the order written.
 */

import { create } from "zustand";
import type { ImageInput } from "../../shared/agent";
import { agent, describeError } from "../agent/client";
import { useSessions } from "./sessions";
import { useUi } from "./ui";

export interface QueuedMessage {
  id: string;
  text: string;
  images: ImageInput[];
}

interface QueueState {
  bySession: Record<string, QueuedMessage[]>;
  add(sessionId: string, message: Omit<QueuedMessage, "id">): void;
  remove(sessionId: string, id: string): void;
  /** Move one message to the front, to go out next. */
  promote(sessionId: string, id: string): void;
  /** Remove and return every message of a session. */
  take(sessionId: string): QueuedMessage[];
}

export const useQueue = create<QueueState>()((set, get) => ({
  bySession: {},
  add: (sessionId, message) =>
    set((s) => ({ bySession: { ...s.bySession, [sessionId]: [...(s.bySession[sessionId] ?? []), { ...message, id: crypto.randomUUID() }] } })),
  remove: (sessionId, id) => set((s) => ({ bySession: { ...s.bySession, [sessionId]: (s.bySession[sessionId] ?? []).filter((m) => m.id !== id) } })),
  promote: (sessionId, id) =>
    set((s) => {
      const list = s.bySession[sessionId] ?? [];
      const picked = list.find((m) => m.id === id);
      return picked ? { bySession: { ...s.bySession, [sessionId]: [picked, ...list.filter((m) => m !== picked)] } } : s;
    }),
  take: (sessionId) => {
    const list = get().bySession[sessionId] ?? [];
    if (list.length > 0) set((s) => ({ bySession: { ...s.bySession, [sessionId]: [] } }));
    return list;
  },
}));

const EMPTY: QueuedMessage[] = [];

export const useQueued = (sessionId: string | undefined): QueuedMessage[] => useQueue((s) => (sessionId ? (s.bySession[sessionId] ?? EMPTY) : EMPTY));

/** Sessions whose queued message has been sent and whose turn has not ended yet. */
const sending = new Set<string>();

/** Send the next queued message of every session that is free for it. */
function dispatch(): void {
  const { bySession, remove } = useQueue.getState();
  const { views } = useSessions.getState();
  for (const [sessionId, list] of Object.entries(bySession)) {
    const next = list[0];
    if (!next || sending.has(sessionId)) continue;
    const view = views[sessionId];
    if (!view || view.busy || view.pendingRequests.length > 0) continue;
    remove(sessionId, next.id);
    sending.add(sessionId);
    // `queue` waits out a turn the session started on its own in the meantime instead of failing as busy.
    void agent
      .call(view.workspaceId, "session/send", { sessionId, input: next.text, queue: true, ...(next.images.length ? { images: next.images } : {}) })
      .catch((error: unknown) => useUi.getState().toast(describeError(error), "danger"))
      .finally(() => {
        sending.delete(sessionId);
        dispatch();
      });
  }
}

let started = false;

export function startQueue(): void {
  if (started) return;
  started = true;
  useSessions.subscribe(dispatch);
  useQueue.subscribe(dispatch);
}
