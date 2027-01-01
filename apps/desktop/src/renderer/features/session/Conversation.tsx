import { defaultRangeExtractor, type Range, useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDown, ArrowUpRight } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { getLocale, t } from "../../../shared/i18n";
import { blocksOf, type SessionView } from "../../agent/projector/session";
import type { Block } from "../../agent/viewModel";
import { cn, Spinner } from "../../design/primitives";
import { useSessionModels } from "../../lib/modelIndex";
import { ExpandedScope, expandedKey, useExpandedStore } from "../../state/expanded";
import { usePrefs } from "../../state/prefs";
import { useUi } from "../../state/ui";
import { MediaWorkspace } from "./Media";
import { AssistantMessage, NoticeBlock, ThinkingBlock, UserMessage } from "./Messages";
import { RequestBlock } from "./RequestCards";
import { ToolGroup, ToolBlock } from "./ToolCards";
import { isExploreTool, toItems, type Item } from "./conversationItems";
import { useConversationScroll } from "./useConversationScroll";
import { requestVisible } from "./requestVisibility";

/** Space above a row. Padding rather than margin, so the measured row includes it. */
function spacing(item: Item, prev: Item | undefined): string {
  if (!prev) return "";
  const kind = item.kind === "block" ? item.block.kind : "tool";
  const prevKind = prev.kind === "block" ? prev.block.kind : "tool";
  if (kind === "user") return "pt-10";
  // The user bubble already ends with its hover action row.
  if (prevKind === "user") return "pt-1";
  const compact = (k: string, it: Item) =>
    k === "thinking" || it.kind !== "block" || (it.block.kind === "tool" && (isExploreTool(it.block.tool.name) || it.block.tool.name === "TodoWrite"));
  if (compact(kind, item) && compact(prevKind, prev)) return "pt-1";
  if (kind === "assistant" || prevKind === "assistant") return "pt-4";
  return "pt-3";
}

const CARD_TOOLS = new Set(["Task"]);

/** First guess of a row's height before it is measured; only the scrollbar uses it. */
function estimate(item: Item): number {
  if (item.kind === "activity") return 52;
  if (item.kind === "group") return 32;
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
  // Remove the placeholder in the same commit as the first text. An exit
  // animation would reserve an extra row and pull the reply back up later.
  return show ? (
    <motion.div
      initial={{ opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.2, delay: 0.15 }}
      className="mt-3 flex h-7 items-center gap-2 text-[13px]"
    >
      <Spinner className="text-accent" />
      <span className="text-shimmer font-medium">{/^\/compact\b/.test(input ?? "") ? t("正在压缩上下文") : t("正在处理")}</span>
    </motion.div>
  ) : null;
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
  if (item.kind !== "block") return <ToolGroup item={item} />;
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
 * open requests (their forms), the row holding focus, and a row
 * something just jumped to.
 */
interface ConversationProps {
  view: SessionView;
  workspaceName: string;
  startedAt?: number;
}

export function Conversation(props: ConversationProps) {
  return (
    <MediaWorkspace.Provider value={props.view.workspaceId}>
      <SessionConversation key={props.view.id} {...props} />
    </MediaWorkspace.Provider>
  );
}

function SessionConversation({ view, workspaceName, startedAt }: ConversationProps) {
  const list = useRef<HTMLDivElement>(null);
  const [requestAway, setRequestAway] = useState(false);
  const [margin, setMargin] = useState(0);
  const [focused, setFocused] = useState<string | null>(null);
  const [revealed, setRevealed] = useState<{ key: string; call?: string } | null>(null);
  const { labels } = useSessionModels();
  const model = labels.get(view.model) ?? view.model;
  const blocks = useMemo(() => blocksOf(view, labels), [view, labels]);
  const showThinking = usePrefs((s) => s.showThinking);
  const items = useMemo(() => toItems(blocks), [blocks]);
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);

  // Only the newest open request takes keyboard shortcuts.
  const latestRequest = useMemo(() => {
    for (let i = blocks.length - 1; i >= 0; i--) {
      const b = blocks[i]!;
      if (b.kind === "request" && !b.resolution) return b.id;
    }
    return null;
  }, [blocks]);

  const lastAssistant = useMemo(() => {
    for (let i = blocks.length - 1; i >= 0; i--) {
      const block = blocks[i]!;
      // Regenerate only applies to an answer from the current, active turn.
      if (block.kind === "user" || (block.kind === "notice" && (block.icon === "compact" || block.icon === "clear"))) break;
      if (block.kind === "assistant") return block.id;
    }
    return null;
  }, [blocks]);

  // Rows that stay mounted wherever the list is scrolled.
  const pinned = useMemo(() => {
    const out: number[] = [];
    items.forEach((item, i) => {
      if (item.key === focused || item.key === revealed?.key) out.push(i);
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

  const { away, onScroll, latest, locate, reduceMotion, mode } = useConversationScroll(scroller, content, items);
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) => mode.current !== "following" && item.end <= (instance.scrollOffset ?? 0);

  // Rows begin below the date line; the virtualizer counts offsets from the top of the scroller.
  useLayoutEffect(() => {
    const top = list.current?.offsetTop ?? 0;
    if (top !== margin) setMargin(top);
  });

  useLayoutEffect(() => {
    const viewport = scroller.current;
    const card = latestRequest && list.current?.querySelector<HTMLElement>(`[data-request-row="${CSS.escape(latestRequest)}"] [data-request-card]`);
    if (!viewport || !card) {
      setRequestAway(false);
      return;
    }
    const check = () => setRequestAway(!requestVisible(card));
    const observer = new ResizeObserver(check);
    observer.observe(card);
    observer.observe(viewport);
    observer.observe(content.current!);
    viewport.addEventListener("scroll", check, { passive: true });
    check();
    return () => {
      observer.disconnect();
      viewport.removeEventListener("scroll", check);
    };
  }, [latestRequest, scroller, content]);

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
    const index = items.findIndex((item) => {
      if (item.kind === "block") return item.block.id === reveal.blockId;
      return (item.kind === "activity" ? item.entries : item.tools).some((entry) => entry.id === reveal.blockId);
    });
    if (index < 0) {
      useUi.getState().toast(t("这一项已不在对话里"));
      return;
    }
    const item = items[index]!;
    if (item.kind !== "block") useExpandedStore.getState().set(expandedKey(`${view.id}/${item.key}`, "group"), true);
    setRevealed({ key: item.key, call: item.kind !== "block" ? reveal.blockId : undefined });
  }, [reveal, items, view.id]);

  useLayoutEffect(() => {
    if (!revealed) return;
    const row = scroller.current?.querySelector<HTMLElement>(`[data-message-row="${CSS.escape(revealed.key)}"]`);
    const id = revealed.call && CSS.escape(revealed.call);
    const call = id && row?.querySelector<HTMLElement>(`[data-call="${id}"], [data-hint="${id}"]`);
    if (row) locate(call || row);
    const timer = setTimeout(() => setRevealed(null), REVEAL_MS);
    return () => clearTimeout(timer);
  }, [revealed, locate, scroller]);

  const started = new Date(startedAt ?? Date.now());
  const rows = virtualizer.getVirtualItems();

  return (
    <div className="relative min-h-0 flex-1">
      <div ref={scroller} data-conversation-scroller onScroll={onScroll} className="scroll-thin relative h-full overflow-y-auto [overflow-anchor:none]">
        <div ref={content} className="mx-auto w-full max-w-[796px] px-8 pb-10 pt-8">
          <div className="mb-8 flex items-center justify-center gap-2 text-[11.5px] text-fg-3">
            <span>{started.toLocaleString(getLocale(), { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })}</span>
            <span className="size-[3px] rounded-full bg-fg-4" />
            <span>{workspaceName}</span>
            <span className="size-[3px] rounded-full bg-fg-4" />
            <span className="truncate" title={model}>
              {model}
            </span>
          </div>

          <div ref={list} data-conversation={view.id} data-count={items.length} className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
            {rows.map((row) => {
              const item = items[row.index]!;
              // A streaming row gets a different key when committed. Fading
              // either row in makes the first words and the final reply flash.
              const fresh = !seen.has(item.key) && !(item.kind === "block" && (item.block.kind === "assistant" || item.block.kind === "thinking"));
              return (
                <div
                  key={row.key}
                  ref={virtualizer.measureElement}
                  data-index={row.index}
                  data-request-row={item.kind === "block" && item.block.kind === "request" && !item.block.resolution ? item.block.id : undefined}
                  data-message-row={item.key}
                  data-revealed={item.key === revealed?.key || undefined}
                  tabIndex={item.key === revealed?.key || item.key === focused ? -1 : undefined}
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
          {requestAway && latestRequest && (
            <button
              key="request"
              type="button"
              onClick={() => useUi.getState().revealBlock(view.id, latestRequest)}
              className="pointer-events-auto mr-2 flex h-8 items-center gap-1.5 rounded-full bg-accent px-3 text-xs font-medium text-accent-fg shadow-pop hover:brightness-105"
            >
              <ArrowUpRight className="size-3.5" />
              {view.pendingRequests.find((r) => r.id === latestRequest)?.kind === "question" ? t("前往回答") : t("前往审批")}
            </button>
          )}
          {away && (
            <motion.button
              type="button"
              key="latest"
              initial={reduceMotion ? false : { opacity: 0, y: 8, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: reduceMotion ? 0 : 0.12 }}
              onClick={latest}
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
