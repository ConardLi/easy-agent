/**
 * Review comments on the session's changes. The user leaves them on diff
 * lines in the Changes panel and sends them to the Agent together, as one
 * message naming each file, line, and the code around it.
 */

import { create } from "zustand";
import { t } from "../../shared/i18n";
import { type ReviewComment, reviewMessage } from "../agent/review";
import { sendMessage } from "./actions";
import { useQueue } from "./queue";
import { useSessions } from "./sessions";
import { useUi } from "./ui";

interface ReviewState {
  bySession: Record<string, ReviewComment[]>;
  add(sessionId: string, comment: Omit<ReviewComment, "id">): void;
  remove(sessionId: string, id: string): void;
  clear(sessionId: string): void;
}

export const useReview = create<ReviewState>()((set) => ({
  bySession: {},
  add: (sessionId, comment) =>
    set((s) => ({ bySession: { ...s.bySession, [sessionId]: [...(s.bySession[sessionId] ?? []), { ...comment, id: crypto.randomUUID() }] } })),
  remove: (sessionId, id) => set((s) => ({ bySession: { ...s.bySession, [sessionId]: (s.bySession[sessionId] ?? []).filter((c) => c.id !== id) } })),
  clear: (sessionId) => set((s) => ({ bySession: { ...s.bySession, [sessionId]: [] } })),
}));

const EMPTY: ReviewComment[] = [];

export const useComments = (sessionId: string | undefined): ReviewComment[] => useReview((s) => (sessionId ? (s.bySession[sessionId] ?? EMPTY) : EMPTY));

/** Send a session's comments as one message, or queue it while the Agent works. */
export async function sendReview(sessionId: string): Promise<void> {
  const comments = useReview.getState().bySession[sessionId] ?? [];
  const view = useSessions.getState().views[sessionId];
  if (comments.length === 0 || !view) return;
  const text = reviewMessage(comments);
  const { toast } = useUi.getState();
  if (view.busy || (useQueue.getState().bySession[sessionId]?.length ?? 0) > 0) {
    useQueue.getState().add(sessionId, { text, images: [] });
    useReview.getState().clear(sessionId);
    toast(t("评论已排队，这一轮结束后发给 Agent"));
    return;
  }
  if (useSessions.getState().activeId !== sessionId) return;
  if (await sendMessage(text)) {
    useReview.getState().clear(sessionId);
    toast(t("评论已发给 Agent"), "success");
  }
}
