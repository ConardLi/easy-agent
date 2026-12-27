/** The decision buttons have to be in view. A tall plan may be longer than the conversation viewport. */
export function requestVisible(card: HTMLElement) {
  const viewport = card.closest<HTMLElement>("[data-conversation-scroller]");
  if (!viewport || !card.checkVisibility({ visibilityProperty: true })) return false;
  const bounds = viewport.getBoundingClientRect();
  const rect = card.getBoundingClientRect();
  const visible = Math.min(bounds.bottom, rect.bottom) - Math.max(bounds.top, rect.top);
  return visible >= Math.min(bounds.height, rect.height) * 0.65 && rect.bottom <= bounds.bottom + 2;
}
