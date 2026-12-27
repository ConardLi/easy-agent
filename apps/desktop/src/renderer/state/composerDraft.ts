/** Keep unsent input in this window across conversation switches and composer remounts. */
import { create } from "zustand";
import type { ImageInput } from "../../shared/agent";
import { t } from "../../shared/i18n";
import type { Attachment } from "../agent/viewModel";
import { uid } from "../lib/format";

interface ComposerDraft {
  text: string;
  attachments: (Attachment & { image: ImageInput })[];
}

const EMPTY: ComposerDraft = { text: "", attachments: [] };
const useDrafts = create<Record<string, ComposerDraft>>()(() => ({}));

export const draftKey = (workspaceId?: string, sessionId?: string) => JSON.stringify([workspaceId, sessionId]);
export const readDraft = (key: string): ComposerDraft => useDrafts.getState()[key] ?? EMPTY;

function update(key: string, edit: (previous: ComposerDraft) => ComposerDraft): void {
  const next = edit(readDraft(key));
  if (next.text || next.attachments.length) useDrafts.setState({ [key]: next });
  else if (useDrafts.getState()[key]) {
    const { [key]: _, ...rest } = useDrafts.getState();
    useDrafts.setState(rest, true);
  }
}

export const clearDraft = (key: string): void => update(key, () => EMPTY);

export function useDraftField<K extends keyof ComposerDraft>(key: string, field: K) {
  type Value = ComposerDraft[K];
  const value = useDrafts((s) => (s[key] ?? EMPTY)[field]);
  const setValue = (next: Value | ((value: Value) => Value)) =>
    update(key, (previous) => ({ ...previous, [field]: typeof next === "function" ? next(previous[field]) : next }));
  return [value, setValue] as const;
}

/** A late send must not clear text or attachments added while waiting for the reply. */
export function clearSubmitted(key: string, submitted: ComposerDraft): void {
  const ids = new Set(submitted.attachments.map((a) => a.id));
  update(key, (current) => ({
    text: current.text === submitted.text ? "" : current.text,
    attachments: current.attachments.filter((a) => !ids.has(a.id)),
  }));
}

export function restoreDraft(key: string, messages: { text: string; images: ImageInput[] }[]): void {
  if (!messages.length) return;
  update(key, (current) => ({
    text: [...messages.map((m) => m.text), current.text].filter(Boolean).join("\n\n"),
    attachments: [
      ...messages
        .flatMap((m) => m.images)
        .map((image, i) => ({
          id: uid("att"),
          kind: "image" as const,
          name: t("图片 {index}", { index: i + 1 }),
          preview: `center / cover no-repeat url(data:${image.mimeType};base64,${image.data})`,
          image,
        })),
      ...current.attachments,
    ],
  }));
}
