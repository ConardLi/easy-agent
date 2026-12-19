import { defaultRangeExtractor, type Range, useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDown } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { getLocale, t } from "../../../shared/i18n";
import { blocksOf, type SessionView } from "../../agent/projector/session";
import type { Block, ToolCall } from "../../agent/viewModel";
import { cn, Spinner } from "../../design/primitives";
import { ExpandedScope, expandedKey, useExpandedStore } from "../../state/expanded";
import { usePrefs } from "../../state/prefs";
import { useUi } from "../../state/ui";
import { AssistantMessage, NoticeBlock, ThinkingBlock, UserMessage } from "./Messages";
import { RequestBlock } from "./RequestCards";
import { ExploreGroup, isExploreTool, ToolBlock } from "./ToolCards";

export type Item = { key: string; kind: "block"; block: Block } | { key: string; kind: "explore"; tools: ToolCall[] };

/**
 * Rows of the conversation: blocks, with consecutive reads and searches
 * folded into one group. Keys are unique; blocks kept from before a clear or
 * compaction can repeat an id of the current conversation.
 */
export function toItems(blocks: Block[]): Item[] {
  const items: Item[] = [];
  const seen = new Map<string, number>();
  const push = (item: Item) => {
    const n = seen.get(item.key) ?? 0;
    seen.set(item.key, n + 1);
    items.push(n === 0 ? item : { ...item, key: `${item.key}#${n}` });
  };
  let run: ToolCall[] = [];
  const flush = () => {
    if (run.length === 0) return;
    if (run.length === 1) push({ key: run[0]!.id, kind: "block", block: { kind: "tool", id: run[0]!.id, tool: run[0]! } });
    else push({ key: `g_${run[0]!.id}`, kind: "explore", tools: run });
    run = [];
  };
  for (const b of blocks) {
    if (b.kind === "tool" && isExploreTool(b.tool.name)) {
      run.push(b.tool);
      continue;
    }
    flush();
    push({ key: b.id, kind: "block", block: b });
  }
  flush();
  return items;
}

/** Space above a row. Padding rather than margin, so the measured row includes it. */
function spacing(item: Item, prev: Item | undefined): string {
  if (!prev) return "";
  const kind = item.kind === "block" ? item.block.kind : "tool";
  const prevKind = prev.kind === "block" ? prev.block.kind : "tool";
  if (kind === "user") return "pt-10";
  // The user bubble already ends with its hover action row.
  if (prevKind === "user") return "pt-1";
  const compact = (k: string, it: Item) =>
    k === "thinking" ||
    it.kind === "explore" ||
    (it.kind === "block" && it.block.kind === "tool" && (isExploreTool(it.block.tool.name) || it.block.tool.name === "TodoWrite"));
  if (compact(kind, item) && compact(prevKind, prev)) return "pt-1";
  if (kind === "assistant" || prevKind === "assistant") return "pt-4";
  return "pt-3";
}

const CARD_TOOLS = new Set(["Edit", "Write", "Bash", "Task"]);

/** First guess of a row's height before it is measured; only the scrollbar uses it. */
function estimate(item: Item): number {
  if (item.kind === "explore") return 32;
  const b = item.block;
  switch (b.kind) {
    case "user":
      return 120 + Math.min(400, Math.floor(b.text.length / 70) * 26);
    case "assistant":
      return 40 + Math.min(1600, Math.ceil(b.text.length / 70) * 27);
    case "tool":
      return CARD_TOOLS.has(b.tool.name) ? 180 : 32;
    case "request":
      return 140;
    default:
      return 32;
  }
}

/** Rows drawn beyond the visible area on each side. */
const OVERSCAN = 6;
/** How long a row stays highlighted after something jumped to it. */
const REVEAL_MS = 1600;

function Working({ busy, blocks, input }: { busy: boolean; blocks: Block[]; input: string | undefined }) {
  const last = blocks[blocks.length - 1];
  const show =
    busy &&
    !(
      last &&
      ((last.kind === "request" && !last.resolution) ||
        (last.kind === "assistant" && last.streaming) ||
        (last.kind === "thinking" && last.streaming) ||
        (last.kind === "tool" && last.tool.status === "running"))
    );
  return (
    <AnimatePresence>
      {show && (
        <motion.div
          initial={{ opacity: 0, y: 4 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.2, delay: 0.15 }}
          className="mt-3 flex h-7 items-center gap-2 text-[13px]"
        >
          <Spinner className="text-accent" />
          <span className="text-shimmer font-medium">{/^\/compact\b/.test(input ?? "") ? t("正在压缩上下文") : t("正在处理")}</span>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

function Row({
  item,
  view,
  showThinking,
  latestRequest,
  lastAssistant,
}: {
  item: Item;
  view: SessionView;
  showThinking: boolean;
  latestRequest: string | null;
  lastAssistant: string | null;
}) {
  if (item.kind === "explore") return <ExploreGroup tools={item.tools} />;
  const { block } = item;
  switch (block.kind) {
    case "user":
      return <UserMessage block={block} sessionId={view.id} busy={view.busy} />;
    case "assistant":
      return <AssistantMessage block={block} last={block.id === lastAssistant} sessionId={view.id} busy={view.busy} />;
    case "thinking":
      return <ThinkingBlock block={block} showThinking={showThinking} />;
    case "tool":
      return <ToolBlock tool={block.tool} />;
    case "request":
      return <RequestBlock block={block} sessionId={view.id} cwd={view.cwd} latest={block.id === latestRequest} />;
    default:
      return <NoticeBlock block={block} busy={view.busy} />;
  }
}

/**
 * The conversation of one session. Only the rows near the visible area are
 * in the document, so a session of thousands of messages scrolls like a
 * short one. Rows that must keep working while scrolled away stay mounted:
 * open requests (their keyboard shortcuts), the row holding focus, and a row
 * something just jumped to.
 */
export function Conversation({ view, workspaceName, startedAt }: { view: SessionView; workspaceName: string; startedAt?: number }) {
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [away, setAway] = useState(false);
  const [margin, setMargin] = useState(0);
  const [focused, setFocused] = useState<string | null>(null);
  const [revealed, setRevealed] = useState<string | null>(null);
  const reduceMotion = useReducedMotion();
  const blocks = useMemo(() => blocksOf(view), [view]);
  const showThinking = usePrefs((s) => s.showThinking);
  const items = useMemo(() => toItems(blocks), [blocks]);

  // Only the newest open request takes keyboard shortcuts.
  const latestRequest = useMemo(() => {
    for (let i = blocks.length - 1; i >= 0; i--) {
      const b = blocks[i]!;
      if (b.kind === "request" && !b.resolution) return b.id;
    }
    return null;
  }, [blocks]);

  const lastAssistant = useMemo(() => {
    for (let i = blocks.length - 1; i >= 0; i--) if (blocks[i]!.kind === "assistant") return blocks[i]!.id;
    return null;
  }, [blocks]);

  // Rows that stay mounted wherever the list is scrolled.
  const pinned = useMemo(() => {
    const out: number[] = [];
    items.forEach((item, i) => {
      if (item.key === focused || item.key === revealed) out.push(i);
      else if (item.kind === "block" && item.block.kind === "request" && !item.block.resolution) out.push(i);
    });
    return out;
  }, [items, focused, revealed]);

  const getItemKey = useCallback((i: number) => items[i]!.key, [items]);
  const estimateSize = useCallback((i: number) => estimate(items[i]!), [items]);
  const rangeExtractor = useCallback(
    (range: Range) => {
      const base = defaultRangeExtractor(range);
      if (pinned.length === 0) return base;
      return [...new Set([...base, ...pinned])].sort((a, b) => a - b);
    },
    [pinned],
  );

  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scroller.current,
    estimateSize,
    getItemKey,
    rangeExtractor,
    overscan: OVERSCAN,
    scrollMargin: margin,
  });

  // Rows begin below the date line; the virtualizer counts offsets from the top of the scroller.
  useLayoutEffect(() => {
    const top = list.current?.offsetTop ?? 0;
    if (top !== margin) setMargin(top);
  });

  const toBottom = useCallback(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, []);

  // Jump to the bottom when the session changes.
  useLayoutEffect(() => {
    stick.current = true;
    setAway(false);
    setRevealed(null);
    toBottom();
  }, [view.id, toBottom]);

  // Follow new content while pinned to the bottom.
  useLayoutEffect(() => {
    if (stick.current) toBottom();
  }, [items, toBottom]);

  // Rows measured after they mount, streaming text, and opening cards change the height without a new item.
  useEffect(() => {
    const el = content.current;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      if (stick.current) toBottom();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [toBottom]);

  // The row holding keyboard focus stays mounted, so scrolling with the wheel never drops the focus.
  useEffect(() => {
    const el = list.current;
    if (!el) return;
    const onFocusIn = (e: FocusEvent) => {
      const row = (e.target as HTMLElement).closest<HTMLElement>("[data-message-row]");
      setFocused(row?.dataset.messageRow ?? null);
    };
    const onFocusOut = (e: FocusEvent) => {
      if (!el.contains(e.relatedTarget as Node | null)) setFocused(null);
    };
    el.addEventListener("focusin", onFocusIn);
    el.addEventListener("focusout", onFocusOut);
    return () => {
      el.removeEventListener("focusin", onFocusIn);
      el.removeEventListener("focusout", onFocusOut);
    };
  }, []);

  // Keys of rows already shown; only rows that arrive later fade in, not rows scrolled back into view.
  const known = useRef<{ session: string; keys: Set<string> }>({ session: view.id, keys: new Set() });
  if (known.current.session !== view.id) known.current = { session: view.id, keys: new Set() };
  const seen = known.current.keys;
  useLayoutEffect(() => {
    for (const item of items) seen.add(item.key);
  }, [items, seen]);

  // Another part of the window asked to show a block, e.g. the tool call of a timeline decision.
  const reveal = useUi((s) => s.reveal);
  useEffect(() => {
    if (!reveal || reveal.sessionId !== view.id) return;
    useUi.setState({ reveal: null });
    const index = items.findIndex((item) => (item.kind === "block" ? item.block.id === reveal.blockId : item.tools.some((tool) => tool.id === reveal.blockId)));
    if (index < 0) {
      useUi.getState().toast(t("这一项已不在对话里"));
      return;
    }
    const item = items[index]!;
    if (item.kind === "explore") useExpandedStore.getState().set(expandedKey(`${view.id}/${item.key}`, "group"), true);
    stick.current = false;
    setRevealed(item.key);
    virtualizer.scrollToIndex(index, { align: "center" });
  }, [reveal, items, view.id, virtualizer]);

  // The revealed row is always drawn (see `pinned`); move focus there so the keyboard continues from it.
  useEffect(() => {
    if (!revealed) return;
    scroller.current?.querySelector<HTMLElement>(`[data-message-row="${CSS.escape(revealed)}"]`)?.focus({ preventScroll: true });
    const timer = setTimeout(() => setRevealed(null), REVEAL_MS);
    return () => clearTimeout(timer);
  }, [revealed]);

  const started = new Date(startedAt ?? Date.now());
  const rows = virtualizer.getVirtualItems();

  return (
    <div className="relative min-h-0 flex-1">
      <div
        ref={scroller}
        data-conversation-scroller
        onScroll={(e) => {
          const el = e.currentTarget;
          const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
          stick.current = distance < 64;
          setAway(distance > 240);
        }}
        className="scroll-thin relative h-full overflow-y-auto"
      >
        <div ref={content} className="mx-auto w-full max-w-[796px] px-8 pb-10 pt-8">
          <div className="mb-8 flex items-center justify-center gap-2 text-[11.5px] text-fg-3">
            <span>{started.toLocaleString(getLocale(), { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })}</span>
            <span className="size-[3px] rounded-full bg-fg-4" />
            <span>{workspaceName}</span>
            <span className="size-[3px] rounded-full bg-fg-4" />
            <span>{view.model}</span>
          </div>

          <div ref={list} data-conversation={view.id} data-count={items.length} className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
            {rows.map((row) => {
              const item = items[row.index]!;
              const fresh = !seen.has(item.key);
              return (
                <div
                  key={row.key}
                  ref={virtualizer.measureElement}
                  data-index={row.index}
                  data-message-row={item.key}
                  data-revealed={item.key === revealed || undefined}
                  tabIndex={item.key === revealed || item.key === focused ? -1 : undefined}
                  className={cn("absolute left-0 top-0 w-full outline-none", spacing(item, items[row.index - 1]))}
                  style={{ transform: `translateY(${row.start - virtualizer.options.scrollMargin}px)` }}
                >
                  <ExpandedScope.Provider value={`${view.id}/${item.key}`}>
                    <motion.div
                      initial={fresh && !reduceMotion ? { opacity: 0, y: 4 } : false}
                      animate={{ opacity: 1, y: 0 }}
                      transition={{ duration: 0.24, ease: [0.16, 1, 0.3, 1] }}
                      className="reveal-target rounded-xl"
                    >
                      <Row item={item} view={view} showThinking={showThinking} latestRequest={latestRequest} lastAssistant={lastAssistant} />
                    </motion.div>
                  </ExpandedScope.Provider>
                </div>
              );
            })}
          </div>
          <Working busy={view.busy} blocks={blocks} input={view.turn?.input} />
        </div>
      </div>

      <div className="pointer-events-none absolute inset-x-0 bottom-4 flex justify-center">
        <AnimatePresence>
          {away && (
            <motion.button
              type="button"
              initial={{ opacity: 0, y: 8, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 8, scale: 0.96 }}
              onClick={() => {
                const el = scroller.current;
                if (!el) return;
                const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
                // Rows far up have only estimated heights; a long smooth scroll would land short of the end.
                if (reduceMotion || distance > el.clientHeight * 3) {
                  stick.current = true;
                  toBottom();
                } else el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
              }}
              className="pointer-events-auto flex h-8 items-center gap-1.5 rounded-full border border-line bg-elevated px-3 text-[12px] font-medium text-fg-2 shadow-pop transition-colors hover:text-fg"
            >
              <ArrowDown className="size-3.5" />
              {t("回到最新")}
            </motion.button>
          )}
        </AnimatePresence>
      </div>
    </div>
  );
}
