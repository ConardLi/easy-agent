import { create } from "zustand";
import type { ImageInput, RewindScope } from "../../shared/agent";
import type { AppInfo } from "../../shared/contract";

/** A rewind waiting for the person to confirm it. */
export interface RewindRequest {
  workspaceId: string;
  sessionId: string;
  /** Checkpoint id; absent for undoing every change of the session. */
  to?: string;
  scope: RewindScope;
  /** Only these files, for a files rewind of one file. */
  paths?: string[];
  /** What follows: the prompt goes back into the composer, or runs again. */
  followUp?: { kind: "edit" | "regenerate"; text: string; images: ImageInput[] };
}

export interface Toast {
  id: string;
  text: string;
  tone: "default" | "success" | "danger";
}

export interface ResumeModelRequest {
  workspaceId: string;
  sessionId: string;
  title: string;
  savedModel: string;
}

export type RightTab = "changes" | "tasks" | "context" | "timeline" | "agents";

/** A block of a session's conversation to scroll to and highlight, e.g. the tool call a timeline decision is about. */
export interface RevealRequest {
  sessionId: string;
  blockId: string;
  nonce: number;
}

interface UiState {
  appInfo: AppInfo | null;
  toasts: Toast[];
  rightPanel: boolean;
  rightTab: RightTab;
  /** A composer picker another control asked to open, e.g. `/model`. */
  picker: "model" | "effort" | null;
  /** Text and images the composer should take over, e.g. after rewinding to a message; `append` keeps what is already typed. */
  composerInject: { text: string; images: ImageInput[]; append: boolean; nonce: number } | null;
  rewind: RewindRequest | null;
  resumeModel: ResumeModelRequest | null;
  reveal: RevealRequest | null;
  /** The ⌘K command palette is open. */
  palette: boolean;
  /** The clone-repository dialog is open. */
  cloning: boolean;
  /** Banners closed in this window, by key; they come back after a restart. */
  dismissed: Record<string, true>;
  setPalette(open: boolean): void;
  setCloning(open: boolean): void;
  dismiss(key: string): void;
  setRightPanel(open: boolean, tab?: RightTab): void;
  setPicker(picker: "model" | "effort" | null): void;
  injectComposer(text: string, images?: ImageInput[], options?: { append?: boolean }): void;
  setRewind(rewind: RewindRequest | null): void;
  revealBlock(sessionId: string, blockId: string): void;
  toast(text: string, tone?: Toast["tone"]): void;
  dismissToast(id: string): void;
}

export const useUi = create<UiState>()((set, get) => ({
  appInfo: null,
  toasts: [],
  rightPanel: false,
  rightTab: "changes",
  picker: null,
  composerInject: null,
  rewind: null,
  resumeModel: null,
  reveal: null,
  palette: false,
  cloning: false,
  dismissed: {},
  setPalette: (palette) => set({ palette }),
  setCloning: (cloning) => set({ cloning, palette: false }),
  dismiss: (key) => set((s) => ({ dismissed: { ...s.dismissed, [key]: true } })),
  setRightPanel: (open, tab) => set((s) => ({ rightPanel: open, rightTab: tab ?? s.rightTab })),
  setPicker: (picker) => set({ picker }),
  injectComposer: (text, images = [], { append = false } = {}) => set({ composerInject: { text, images, append, nonce: Date.now() } }),
  setRewind: (rewind) => set({ rewind }),
  revealBlock: (sessionId, blockId) => set({ reveal: { sessionId, blockId, nonce: Date.now() } }),
  toast: (text, tone = "default") => {
    const id = crypto.randomUUID();
    set((s) => ({ toasts: [...s.toasts.slice(-2), { id, text, tone }] }));
    setTimeout(() => get().dismissToast(id), 2600);
  },
  dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
}));
