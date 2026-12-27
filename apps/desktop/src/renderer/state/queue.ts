/**
 * Messages written while the Agent is working. Each session keeps its own
 * list; the first one goes out once the session is idle and nothing waits on
 * the user, then the next after that turn, so they run in the order written.
 */

import { create } from "zustand";
import type { ImageInput, ResultOf } from "../../shared/agent";
import { t } from "../../shared/i18n";
import { AgentCallError, agent, describeError } from "../agent/client";
import { draftKey, restoreDraft } from "./composerDraft";
import { useSessions } from "./sessions";
import { useUi } from "./ui";

export interface QueuedMessage {
  id: string;
  text: string;
  images: ImageInput[];
  /** Handed to the running turn and waiting for its next step. */
  inserting?: boolean;
  /** Reserve the user's FIFO position while the SDK checks for a standalone control. */
  checking?: boolean;
}

interface QueueState {
  bySession: Record<string, QueuedMessage[]>;
  add(sessionId: string, message: Omit<QueuedMessage, "id">): string;
  remove(sessionId: string, id: string): void;
  /** Move one message to the front, to go out next. */
  promote(sessionId: string, id: string): void;
  /** Take waiting messages, one undelivered insertion, or everything after a host exit. */
  take(sessionId: string, which?: "all" | { insertion: string }): QueuedMessage[];
  mark(sessionId: string, id: string, inserting: boolean): void;
}

export const useQueue = create<QueueState>()((set, get) => ({
  bySession: {},
  add: (sessionId, message) => {
    const id = crypto.randomUUID();
    set((s) => ({ bySession: { ...s.bySession, [sessionId]: [...(s.bySession[sessionId] ?? []), { ...message, id }] } }));
    return id;
  },
  remove: (sessionId, id) => set((s) => ({ bySession: { ...s.bySession, [sessionId]: (s.bySession[sessionId] ?? []).filter((m) => m.id !== id) } })),
  promote: (sessionId, id) =>
    set((s) => {
      const list = s.bySession[sessionId] ?? [];
      const picked = list.find((m) => m.id === id);
      return picked ? { bySession: { ...s.bySession, [sessionId]: [picked, ...list.filter((m) => m !== picked)] } } : s;
    }),
  take: (sessionId, which) => {
    const list = get().bySession[sessionId] ?? [];
    const taken = list.filter((m) => which === "all" || (which ? m.id === which.insertion : !m.inserting));
    if (taken.length) set((s) => ({ bySession: { ...s.bySession, [sessionId]: list.filter((m) => !taken.includes(m)) } }));
    return taken;
  },
  mark: (sessionId, id, inserting) =>
    set((s) => ({ bySession: { ...s.bySession, [sessionId]: (s.bySession[sessionId] ?? []).map((m) => (m.id === id ? { ...m, inserting } : m)) } })),
}));

const EMPTY: QueuedMessage[] = [];

export const useQueued = (sessionId: string | undefined): QueuedMessage[] => useQueue((s) => (sessionId ? (s.bySession[sessionId] ?? EMPTY) : EMPTY));

/** Sessions whose queued message has been sent and whose turn has not ended yet. */
const sending = new Set<string>();
const controlling = new Map<string, number>();

/** A cancel reply may follow turn_completed. Hold the local queue until the draft is restored. */
function holdQueue(sessionId: string): () => void {
  controlling.set(sessionId, (controlling.get(sessionId) ?? 0) + 1);
  return () => {
    const count = controlling.get(sessionId) ?? 0;
    if (count > 1) controlling.set(sessionId, count - 1);
    else controlling.delete(sessionId);
    dispatch();
  };
}

function recover(sessionId: string, failed?: QueuedMessage): void {
  const waiting = useQueue.getState().take(sessionId);
  const view = useSessions.getState().views[sessionId];
  if (view) restoreDraft(draftKey(view.workspaceId, sessionId), failed ? [failed, ...waiting] : waiting);
}

/** Hold all affected sessions before any synchronous notification, including pending turn_completed events. */
export function recoverOnExit(sessionIds: readonly string[]): void {
  const releases = sessionIds.map(holdQueue);
  try {
    for (const id of sessionIds) {
      const pending = useQueue.getState().take(id, "all");
      const view = useSessions.getState().views[id];
      if (view) restoreDraft(draftKey(view.workspaceId, id), pending);
    }
  } finally {
    for (const release of releases) release();
  }
}

/** Keep the queue held until a typed cancellation has preserved its drafts. */
export async function controlBeforeQueue(workspaceId: string, sessionId: string, input: string, turnId?: string): Promise<ResultOf<"session/control">> {
  const release = holdQueue(sessionId);
  const { add, remove } = useQueue.getState();
  const id = add(sessionId, { text: input, images: [], checking: true });
  try {
    const reply = await agent.call(workspaceId, "session/control", { sessionId, input, turnId });
    if (reply.action === "input") {
      // A cancellation or process exit may already have moved this to the original draft.
      useQueue.setState((s) => ({
        bySession: { ...s.bySession, [sessionId]: (s.bySession[sessionId] ?? []).map((m) => (m.id === id ? { ...m, checking: false } : m)) },
      }));
    } else {
      remove(sessionId, id);
      if (reply.action === "cancel") recover(sessionId);
    }
    return reply;
  } catch (error) {
    recover(sessionId);
    throw error;
  } finally {
    release();
  }
}

/** Cancel the addressed session even when a different conversation is now active. */
export async function cancelTask(sessionId: string): Promise<void> {
  const view = useSessions.getState().views[sessionId];
  if (!view) return;
  const release = holdQueue(sessionId);
  try {
    recover(sessionId);
    await agent.call(view.workspaceId, "session/cancel", { sessionId });
  } catch (error) {
    useUi.getState().toast(describeError(error), "danger");
  } finally {
    release();
  }
}

/** Send the next queued message of every session that is free for it. */
function dispatch(): void {
  const { bySession, remove } = useQueue.getState();
  const { views } = useSessions.getState();
  for (const [sessionId, list] of Object.entries(bySession)) {
    const next = list.find((m) => !m.inserting);
    if (!next || next.checking || sending.has(sessionId) || controlling.has(sessionId)) continue;
    const view = views[sessionId];
    if (!view || view.busy || view.pendingRequests.length > 0 || view.progress?.state === "paused") continue;
    // Zustand notifies synchronously. Claim the slot before remove() can re-enter dispatch.
    sending.add(sessionId);
    remove(sessionId, next.id);
    // `queue` waits out a turn the session started on its own in the meantime instead of failing as busy.
    void agent
      .call(view.workspaceId, "session/send", { sessionId, input: next.text, queue: true, ...(next.images.length ? { images: next.images } : {}) })
      .then((result) => {
        if (result.turnId === null && result.reason === "aborted") recover(sessionId, next);
      })
      .catch((error: unknown) => {
        recover(sessionId, next);
        useUi.getState().toast(describeError(error), "danger");
      })
      .finally(() => {
        sending.delete(sessionId);
        dispatch();
      });
  }
}

/**
 * Hand a queued message to the running turn: the Agent reads it after the
 * current step and before its next model request, without an interrupt. It
 * stays listed until then. When no further request comes, the Agent runs it
 * as the next turn on its own.
 */
export async function insertQueued(sessionId: string, id: string): Promise<void> {
  const message = useQueue.getState().bySession[sessionId]?.find((m) => m.id === id);
  const view = useSessions.getState().views[sessionId];
  if (!message || message.inserting || !view) return;
  const { mark, remove, take } = useQueue.getState();
  const restore = () => restoreDraft(draftKey(view.workspaceId, sessionId), take(sessionId, { insertion: id }));
  mark(sessionId, id, true);
  try {
    const result = await agent.call(view.workspaceId, "session/insert", {
      sessionId,
      input: message.text,
      ...(message.images.length ? { images: message.images } : {}),
    });
    if (result.outcome === "blocked" || (result.result?.turnId === null && result.result.reason === "aborted")) {
      restore();
      useUi.getState().toast(t("消息未送达，已放回草稿。{reason}", { reason: result.reason ?? "" }));
    } else remove(sessionId, id);
  } catch (error) {
    // Closing the session drops what it had not taken yet, along with the session.
    if (error instanceof AgentCallError && error.sdkCode === "closed") return remove(sessionId, id);
    restore();
    useUi.getState().toast(describeError(error), "danger");
  }
}

let started = false;

export function startQueue(): void {
  if (started) return;
  started = true;
  useSessions.subscribe(dispatch);
  useQueue.subscribe(dispatch);
}
