import { createContext, useCallback, useContext } from "react";
import { create } from "zustand";

/**
 * Whether a collapsible row of the conversation is open. The message list
 * unmounts rows that scroll far out of view, so a card keeps its state here
 * instead of in the component; only rows someone toggled have an entry.
 */
interface ExpandedStore {
  open: Record<string, boolean>;
  set(key: string, open: boolean): void;
}

export const useExpandedStore = create<ExpandedStore>()((set) => ({
  open: {},
  set: (key, open) => set((s) => ({ open: { ...s.open, [key]: open } })),
}));

/** The session whose rows are being drawn; block ids repeat across sessions. */
export const ExpandedScope = createContext("");

export function expandedKey(scope: string, id: string): string {
  return `${scope}:${id}`;
}

/** `initial` until the row is toggled, then what it was toggled to. */
export function useExpanded(id: string, initial: boolean): [boolean, (next: boolean | ((open: boolean) => boolean)) => void] {
  const key = expandedKey(useContext(ExpandedScope), id);
  const open = useExpandedStore((s) => s.open[key] ?? initial);
  const setOpen = useCallback(
    (next: boolean | ((open: boolean) => boolean)) => {
      const store = useExpandedStore.getState();
      const current = store.open[key] ?? initial;
      store.set(key, typeof next === "function" ? next(current) : next);
    },
    [key, initial],
  );
  return [open, setOpen];
}
