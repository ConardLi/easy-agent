import { ArrowLeft, ArrowRight, ArrowUpRight, ChevronRight, GitBranch, History, RefreshCw, X } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import type { DecisionKind, DecisionRecord, RequestPurpose, TraceEntry, TraceRequestSummary } from "../../../shared/agent";
import { t, tc } from "../../../shared/i18n";
import type { SessionView } from "../../agent/projector/session";
import { agent } from "../../agent/client";
import { Button, cn, IconButton, Spinner, Tooltip } from "../../design/primitives";
import { duration } from "../../lib/format";
import { useAgents } from "../../state/agents";
import { useCustomize } from "../../state/customize";
import { useSessions } from "../../state/sessions";
import { useSettings } from "../../state/settings";
import {
  cancelRead,
  closeScreen,
  hideContent,
  loadContent,
  loadMore,
  loadRequest,
  openScreen,
  openTimeline,
  reload,
  setActiveRow,
  slotKey,
  type TimelineSlot,
  useRequestDetail,
  useTimeline,
} from "../../state/timeline";
import { useUi } from "../../state/ui";
import { primaryAgentOf, useRuntime } from "../../state/workspaces";
import { componentName, type ConfigureTarget } from "../requests/model";
import {
  bodyText,
  clockOf,
  contentLabel,
  contentShort,
  DECISION_KINDS,
  type DecisionEntry,
  decisionLabel,
  decisionSummary,
  decisionTarget,
  estimatedTokens,
  type NoteFix,
  noteLines,
  number,
  outcomeLabel,
  PURPOSES,
  providerInputTokens,
  purposeLabel,
  type RequestEntry,
  requestBytes,
  requestOutcome,
  requestSummary,
  requestTarget,
  seconds,
  type TimelineFilter,
  type TimelineKind,
  type TimelineRow,
  type TimelineScreen,
  timelineRows,
  type TimelineTurn,
  timelineTurns,
} from "./model";

type Screen = TimelineScreen;

function kinds(): { value: TimelineKind; label: string }[] {
  return [
    { value: "all", label: t("全部") },
    { value: "request", label: t("请求") },
    { value: "decision", label: t("决定") },
  ];
}

const TONES = { ok: "text-success", warn: "text-warning", danger: "text-danger", muted: "text-fg-3" } as const;

export function TimelineTab({ view }: { view: SessionView }) {
  const key = slotKey(view.workspaceId, view.id);
  const slot = useTimeline((s) => s.slots[key]);
  const runtime = useRuntime(view.workspaceId);
  const harness = useSessions((s) => s.agentOf[view.id]) ?? primaryAgentOf(runtime);
  const contextRequest = useCustomize((s) => s.contexts[view.id]?.request?.requestId);
  const stack = slot?.screens ?? [];
  useEffect(() => openTimeline(view.workspaceId, view.id), [view.workspaceId, view.id]);

  const configure = (target: ConfigureTarget) => useAgents.getState().openAgents(harness, target.tab, target.row);
  const open = (screen: Screen) => openScreen(view.workspaceId, view.id, screen);
  const back = () => closeScreen(view.workspaceId, view.id);
  const screen = stack.at(-1);
  const common = { workspaceId: view.workspaceId, sessionId: view.id, onBack: back, onOpen: open, onConfigure: configure, depth: stack.length };

  return (
    <div data-timeline={view.id} className="flex flex-col gap-3 p-3">
      {screen?.type === "request" ? (
        <RequestScreen key={`r:${screen.requestId}:${stack.length}`} requestId={screen.requestId} contextRequest={contextRequest} {...common} />
      ) : screen?.type === "decision" ? (
        <DecisionScreen key={`d:${screen.entry.decision.decisionId}:${stack.length}`} entry={screen.entry} {...common} />
      ) : slot ? (
        <TimelineList slot={slot} onOpen={open} onConfigure={configure} />
      ) : (
        <Status>{t("正在读取记录…")}</Status>
      )}
    </div>
  );
}

function Status({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div role="status" className="flex items-center gap-2 rounded-xl border border-line bg-canvas px-3 py-3 text-[12px] text-fg-3">
      <Spinner />
      <span className="flex-1">{children}</span>
      {action}
    </div>
  );
}

/** `text` with its first `part` set in `className`, e.g. the count of a translated "{count} records". */
function emphasize(text: string, part: string, className: string): ReactNode {
  const at = text.indexOf(part);
  if (at < 0) return text;
  return (
    <>
      {text.slice(0, at)}
      <span className={className}>{part}</span>
      {text.slice(at + part.length)}
    </>
  );
}

function Failure({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div role="alert" className="flex flex-col items-start gap-1.5 rounded-lg border border-danger/30 bg-danger/5 p-3 text-[12px] text-danger">
      <span className="break-all">{message}</span>
      <Button size="sm" variant="ghost" onClick={onRetry}>
        <RefreshCw />
        {t("重试")}
      </Button>
    </div>
  );
}

// ─── List ─────────────────────────────────────────────────────────────────

/** Where a setting a note names is changed. */
function NoteFixes({ fixes, onConfigure }: { fixes: NoteFix[]; onConfigure: (target: ConfigureTarget) => void }) {
  return (
    <span className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5">
      {fixes.map((fix) =>
        fix === "trace" ? (
          <LinkButton key={fix} onClick={() => onConfigure({ tab: "features", row: "trace.level" })}>
            {t("trace.level 在 Agent 页的「其他」里")}
          </LinkButton>
        ) : (
          <LinkButton key={fix} onClick={() => useSettings.getState().openSettings("data")}>
            {t("cleanupPeriodDays 在 设置 · 会话与存储 ·「自动清理」")}
          </LinkButton>
        ),
      )}
    </span>
  );
}

/** Prompts of the session's turns by turn id; the same ids the records carry. */
function useTurnPrompts(workspaceId: string, sessionId: string, turns: number): Map<string, string> {
  const [prompts, setPrompts] = useState<Map<string, string>>(() => new Map());
  useEffect(() => {
    if (turns === 0) return;
    let current = true;
    agent
      .call(workspaceId, "session/checkpoints", { sessionId })
      .then(({ checkpoints }) => {
        if (current) setPrompts(new Map(checkpoints.map((c) => [c.id, c.prompt.replace(/\s+/g, " ").trim()])));
      })
      // Without prompts the turns are numbered instead.
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [workspaceId, sessionId, turns]);
  return prompts;
}

type TreeItem = { kind: "turn"; turn: TimelineTurn; ti: number } | { kind: "row"; row: TimelineRow; ti: number; rowIndex: number };

function TimelineList({ slot, onOpen, onConfigure }: { slot: TimelineSlot; onOpen: (screen: Screen) => void; onConfigure: (target: ConfigureTarget) => void }) {
  const { workspaceId, sessionId, filter } = slot;
  const { rows: all, counts } = useMemo(() => timelineRows(slot.entries), [slot.entries]);
  const turns = useMemo(() => timelineTurns(all), [all]);
  const prompts = useTurnPrompts(workspaceId, sessionId, turns.length);
  // The latest turn starts open, earlier ones closed; a turn the person opened or closed stays that way.
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  const keyOf = (turn: TimelineTurn, i: number) => turn.id || `#${i}`;
  const isOpen = (turn: TimelineTurn, i: number) => toggled[keyOf(turn, i)] ?? i === turns.length - 1;
  // The tree's visible items: each turn, then its records while it is open.
  const items: TreeItem[] = [];
  let shownRows = 0;
  turns.forEach((turn, ti) => {
    items.push({ kind: "turn", turn, ti });
    if (isOpen(turn, ti)) for (const row of turn.rows) items.push({ kind: "row", row, ti, rowIndex: shownRows++ });
  });
  const toggle = (turn: TimelineTurn, ti: number, open = !isOpen(turn, ti)) => setToggled((s) => ({ ...s, [keyOf(turn, ti)]: open }));
  const setActive = (item: number) => setActiveRow(workspaceId, sessionId, item);
  const active = slot.active;
  const list = useRef<HTMLDivElement>(null);
  const index = Math.min(active, Math.max(items.length - 1, 0));
  const setFilter = (next: TimelineFilter) => {
    void reload(workspaceId, sessionId, next);
  };
  const openRow = (row: TimelineRow | undefined) => {
    if (!row) return;
    const { entry } = row;
    if (entry.kind === "request") onOpen({ type: "request", requestId: entry.request.requestId });
    else if (entry.kind === "decision") onOpen({ type: "decision", entry });
    else onOpen({ type: "request", requestId: entry.requestId });
  };
  useEffect(() => {
    list.current
      ?.querySelector<HTMLElement>(`#timeline-item-${index} > [data-item-line], #timeline-item-${index}[data-entry]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [index]);
  const onKeyDown = (event: KeyboardEvent) => {
    const item = items[index];
    const step = { ArrowDown: 1, ArrowUp: -1, PageDown: 10, PageUp: -10 }[event.key];
    if (step !== undefined) setActive(Math.max(0, Math.min(items.length - 1, index + step)));
    else if (event.key === "Home") setActive(0);
    else if (event.key === "End") {
      setActive(items.length - 1);
      if (slot.hasMore) void loadMore(workspaceId, sessionId);
    } else if (!item) return;
    else if (event.key === "Enter" || event.key === " ") {
      if (item.kind === "turn") toggle(item.turn, item.ti);
      else openRow(item.row);
    } else if (event.key === "ArrowRight" && item.kind === "turn") {
      if (!isOpen(item.turn, item.ti)) toggle(item.turn, item.ti, true);
      else if (items[index + 1]?.kind === "row") setActive(index + 1);
    } else if (event.key === "ArrowLeft") {
      if (item.kind === "row") setActive(items.findIndex((other) => other.kind === "turn" && other.ti === item.ti));
      else if (isOpen(item.turn, item.ti)) toggle(item.turn, item.ti, false);
    } else return;
    event.preventDefault();
  };
  const notes = slot.status === "ready" ? noteLines(slot.notes, all.length === 0) : [];
  const level = slot.notes.level;
  const shown = `${all.length}${slot.hasMore ? "+" : ""}`;

  return (
    <>
      <div className="flex items-center gap-2 px-0.5">
        <span className="text-[12px] text-fg-2">{emphasize(t("{count} 条记录", { count: shown }), shown, "tabular font-medium text-fg")}</span>
        {level && (
          <Tooltip content={t("在 Agent 页的「其他」里查看")}>
            <button
              type="button"
              onClick={() => onConfigure({ tab: "features", row: "trace.level" })}
              className="rounded-md bg-surface-2 px-1.5 py-0.5 font-mono text-[10.5px] text-fg-3 hover:text-fg-2"
            >
              trace.level: {level}
            </button>
          </Tooltip>
        )}
        {slot.notes.source === "memory" && <span className="rounded-md bg-surface-2 px-1.5 py-0.5 text-[10.5px] text-fg-3">{t("内存")}</span>}
        <span className="flex-1" />
        <Tooltip content={t("重新读取")}>
          <IconButton size="sm" aria-label={t("刷新记录")} onClick={() => void reload(workspaceId, sessionId, filter)}>
            <RefreshCw />
          </IconButton>
        </Tooltip>
      </div>
      <p className="px-0.5 text-[11px] leading-relaxed text-fg-3">{t("这些记录只在这里查看，不会发给模型。Token 带 ≈ 的是估算，其余是提供方计数。")}</p>
      <div className="flex items-center gap-2">
        <fieldset aria-label={t("记录类型")} className="flex rounded-[10px] bg-surface-2 p-[3px]">
          {kinds().map((k) => (
            <button
              key={k.value}
              type="button"
              aria-pressed={filter.kind === k.value}
              onClick={() => setFilter({ kind: k.value })}
              className={cn(
                "flex h-6 items-center rounded-[7px] px-2.5 text-[12px] font-medium transition-colors",
                filter.kind === k.value ? "bg-canvas text-fg shadow-[0_1px_2px_rgb(0_0_0/0.12),0_0_0_1px_var(--line)]" : "text-fg-3 hover:text-fg-2",
              )}
            >
              {k.label}
            </button>
          ))}
        </fieldset>
        {filter.kind === "request" && (
          <select
            aria-label={t("请求用途")}
            value={filter.purpose ?? ""}
            onChange={(e) => setFilter({ kind: "request", ...(e.target.value ? { purpose: e.target.value as RequestPurpose } : {}) })}
            className="h-7 min-w-0 flex-1 rounded-lg border border-line bg-canvas px-2 text-[12px] text-fg"
          >
            <option value="">{t("全部用途")}</option>
            {PURPOSES.map((purpose) => (
              <option key={purpose} value={purpose}>
                {purposeLabel(purpose)}
              </option>
            ))}
          </select>
        )}
        {filter.kind === "decision" && (
          <select
            aria-label={t("决定类型")}
            value={filter.decisionKind ?? ""}
            onChange={(e) => setFilter({ kind: "decision", ...(e.target.value ? { decisionKind: e.target.value as DecisionKind } : {}) })}
            className="h-7 min-w-0 flex-1 rounded-lg border border-line bg-canvas px-2 text-[12px] text-fg"
          >
            <option value="">{t("全部类型")}</option>
            {DECISION_KINDS.map((kind) => (
              <option key={kind} value={kind}>
                {decisionLabel(kind)}
              </option>
            ))}
          </select>
        )}
      </div>
      {slot.status === "loading" && (
        <Status
          action={
            <Button size="sm" variant="ghost" onClick={() => cancelRead(workspaceId, sessionId)}>
              <X />
              {t("取消")}
            </Button>
          }
        >
          {t("正在读取记录…")}
        </Status>
      )}
      {slot.status === "error" && <Failure message={slot.error ?? t("读取失败")} onRetry={() => void reload(workspaceId, sessionId, filter)} />}
      {slot.status === "cancelled" && (
        <div role="status" className="flex items-center justify-between rounded-lg border border-line bg-canvas px-3 py-2 text-[12px] text-fg-3">
          {t("已取消读取。")}
          <Button size="sm" variant="ghost" onClick={() => void reload(workspaceId, sessionId, filter)}>
            <RefreshCw />
            {t("重新读取")}
          </Button>
        </div>
      )}
      {notes.map((note) => (
        <p
          key={note.text}
          role="note"
          className={cn(
            "rounded-lg border px-3 py-2 text-[11.5px] leading-relaxed",
            note.tone === "warn" ? "border-warning/30 bg-warning/5 text-warning" : "border-line bg-canvas text-fg-3",
          )}
        >
          {note.text}
          {note.fix && <NoteFixes fixes={note.fix} onConfigure={onConfigure} />}
        </p>
      ))}
      {all.length > 0 && (
        <div
          ref={list}
          role="tree"
          aria-label={t("记录")}
          tabIndex={0}
          aria-activedescendant={`timeline-item-${index}`}
          onKeyDown={onKeyDown}
          className="overflow-hidden rounded-xl border border-line bg-canvas focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
        >
          {items.map((item, i) => {
            if (item.kind === "row") {
              return (
                <Row
                  key={item.row.id}
                  row={item.row}
                  id={`timeline-item-${i}`}
                  index={item.rowIndex}
                  selected={i === index}
                  count={item.row.entry.kind === "request" ? counts.get(item.row.entry.request.requestId) : undefined}
                  onSelect={() => {
                    setActive(i);
                    openRow(item.row);
                  }}
                />
              );
            }
            const { turn, ti } = item;
            const open = isOpen(turn, ti);
            const prompt = prompts.get(turn.id);
            const title = prompt || (turn.id ? t("第 {n} 轮", { n: ti + 1 }) : t("轮次之外的记录"));
            return (
              // biome-ignore lint/a11y/useKeyWithClickEvents: the tree handles the keys for its items
              <div
                key={keyOf(turn, ti)}
                id={`timeline-item-${i}`}
                role="treeitem"
                tabIndex={-1}
                aria-level={1}
                aria-expanded={open}
                aria-selected={i === index}
                data-turn={turn.id}
                onClick={() => {
                  setActive(i);
                  toggle(turn, ti);
                }}
                className={cn(
                  "flex w-full cursor-default items-center gap-1.5 border-b border-line px-2.5 py-1.5 text-left outline-none",
                  i === index ? "bg-accent-softer" : "bg-surface-2/40 hover:bg-surface-2/70",
                )}
              >
                <ChevronRight className={cn("size-3 shrink-0 text-fg-4 transition-transform", open && "rotate-90")} />
                <span title={prompt} className="min-w-0 flex-1 truncate text-[11.5px] font-medium text-fg-2">
                  {title}
                </span>
                <span className="tabular shrink-0 text-[10.5px] text-fg-3">
                  {[t("{count} 个请求", { count: turn.requests }), turn.durationMs !== undefined ? duration(turn.durationMs) : ""].filter(Boolean).join(" · ")}
                </span>
              </div>
            );
          })}
        </div>
      )}
      {slot.inflight.length > 0 && (
        <div className="flex flex-col gap-1">
          {slot.inflight.map((request) => (
            <div
              key={request.requestId}
              data-inflight={request.requestId}
              className="flex items-center gap-2 rounded-lg border border-dashed border-line px-3 py-2 text-[11.5px] text-fg-3"
            >
              <Spinner className="text-accent" />
              <span className="flex-1 truncate">{t("{purpose} · {model} 进行中", { purpose: purposeLabel(request.purpose), model: request.model })}</span>
              <span className="tabular">{clockOf(request.startedAt)}</span>
            </div>
          ))}
        </div>
      )}
      {slot.status === "ready" && slot.hasMore && (
        <div className="flex flex-col items-stretch gap-1.5">
          {slot.more === "error" && <Failure message={slot.moreError ?? t("读取失败")} onRetry={() => void loadMore(workspaceId, sessionId)} />}
          {slot.more === "loading" ? (
            <Status
              action={
                <Button size="sm" variant="ghost" onClick={() => cancelRead(workspaceId, sessionId)}>
                  {t("取消")}
                </Button>
              }
            >
              {t("正在读取更多…")}
            </Status>
          ) : (
            slot.more !== "error" && (
              <Button size="sm" variant="secondary" onClick={() => void loadMore(workspaceId, sessionId)}>
                {t("加载更多")}
              </Button>
            )
          )}
        </div>
      )}
    </>
  );
}

function Row({
  row,
  id,
  index,
  selected,
  count,
  onSelect,
}: {
  row: TimelineRow;
  id: string;
  index: number;
  selected: boolean;
  count?: Extract<TraceEntry, { kind: "token_count" }>["tokenCount"];
  onSelect: () => void;
}) {
  const { entry } = row;
  let label: string;
  let summary: string;
  let time: string;
  let outcome: { tone: keyof typeof TONES; text: string } | undefined;
  let agentType: string | undefined;
  if (entry.kind === "request") {
    const { request } = entry;
    label = purposeLabel(request.purpose);
    summary = requestSummary(request);
    time = request.startedAt;
    outcome = requestOutcome(request);
    agentType = request.agent?.type;
  } else if (entry.kind === "decision") {
    const { decision } = entry;
    label = decisionLabel(decision.kind);
    summary = decisionSummary(decision);
    time = decision.time;
    outcome = { tone: /deny|fail|block|error|timeout|rejected/i.test(decision.outcome) ? "danger" : "ok", text: outcomeLabel(decision.outcome) };
    agentType = decision.agent?.type;
  } else {
    label = t("Token 计数");
    summary =
      entry.tokenCount.status === "counted"
        ? t("提供方计数 {count}", { count: number(entry.tokenCount.total) })
        : t("计数 {status}", { status: entry.tokenCount.status });
    time = "";
  }
  const Icon = entry.kind === "decision" ? GitBranch : ArrowUpRight;
  return (
    // biome-ignore lint/a11y/useFocusableInteractive: focus stays on the listbox, which tracks the active option
    // biome-ignore lint/a11y/useKeyWithClickEvents: the tree handles the keys for its items
    <div
      id={id}
      role="treeitem"
      aria-level={2}
      aria-selected={selected}
      data-index={index}
      data-entry={row.id}
      onClick={onSelect}
      style={{ paddingLeft: 12 + row.depth * 14 }}
      className={cn(
        "flex cursor-default items-start gap-2 border-b border-line py-2 pr-2.5 last:border-b-0 [contain-intrinsic-size:auto_52px] [content-visibility:auto]",
        selected ? "bg-accent-softer" : "hover:bg-surface-2/50",
      )}
    >
      <Icon className={cn("mt-0.5 size-3.5 shrink-0", entry.kind === "decision" ? "text-fg-3" : "text-accent")} />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5">
          <span className="text-[12px] font-medium text-fg">{label}</span>
          {agentType && <span className="truncate rounded bg-surface-2 px-1 text-[10.5px] text-fg-3">{agentType}</span>}
          {outcome && <span className={cn("ml-auto shrink-0 truncate text-[10.5px]", TONES[outcome.tone])}>{outcome.text}</span>}
        </span>
        <span className="mt-0.5 block truncate text-[11.5px] text-fg-2">{summary}</span>
        <span className="mt-0.5 flex gap-2 text-[10.5px] text-fg-3">
          {time && <span className="tabular">{clockOf(time)}</span>}
          {count?.status === "counted" && <span>{t("提供方计数 {count}", { count: number(count.total) })}</span>}
          {entry.kind === "request" && entry.contentStatus !== "none" && <span>{contentShort(entry.contentStatus)}</span>}
          {entry.kind === "request" && (entry.redaction?.redactions ?? 0) > 0 && (
            <span className="text-warning">{t("已脱敏 {count} 处", { count: entry.redaction?.redactions ?? 0 })}</span>
          )}
        </span>
      </span>
      <ChevronRight className="mt-0.5 size-3.5 shrink-0 text-fg-4" />
    </div>
  );
}

// ─── Details ──────────────────────────────────────────────────────────────

interface ScreenProps {
  workspaceId: string;
  sessionId: string;
  depth: number;
  onBack: () => void;
  onOpen: (screen: Screen) => void;
  onConfigure: (target: ConfigureTarget) => void;
}

function Header({ title, sub, depth, onBack }: { title: ReactNode; sub?: ReactNode; depth: number; onBack: () => void }) {
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => button.current?.focus(), []);
  return (
    <div className="flex items-start gap-2">
      <IconButton ref={button} size="sm" aria-label={depth > 1 ? t("返回上一条记录") : t("返回记录列表")} onClick={onBack}>
        <ArrowLeft />
      </IconButton>
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-medium text-fg">{title}</div>
        {sub && <div className="break-all font-mono text-[10.5px] text-fg-3">{sub}</div>}
      </div>
    </div>
  );
}

function Facts({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 rounded-xl border border-line bg-canvas p-3 text-[11.5px]">
      {rows.map(([label, value]) => (
        <div key={label} data-fact={label} className="contents">
          <dt className="text-fg-3">{label}</dt>
          <dd className="min-w-0 break-all text-fg">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function LinkButton({ children, onClick }: { children: ReactNode; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="flex items-center gap-1 text-left text-[11.5px] font-medium text-accent hover:underline">
      {children}
      <ArrowRight className="size-3 shrink-0" />
    </button>
  );
}

const onEscape = (onBack: () => void) => (event: KeyboardEvent) => {
  if (event.key !== "Escape" && !(event.key === "Backspace" && !(event.target instanceof HTMLInputElement))) return;
  event.preventDefault();
  onBack();
};

function RequestScreen({
  workspaceId,
  sessionId,
  requestId,
  contextRequest,
  depth,
  onBack,
  onOpen,
  onConfigure,
}: ScreenProps & { requestId: string; contextRequest?: string }) {
  const detail = useRequestDetail(workspaceId, sessionId, requestId);
  useEffect(() => void loadRequest(workspaceId, sessionId, requestId), [workspaceId, sessionId, requestId]);
  const entry = detail?.page?.entries.find((e): e is RequestEntry => e.kind === "request" && e.request.requestId === requestId);
  const count = detail?.page?.entries.find((e) => e.kind === "token_count" && e.requestId === requestId);
  const linked = (detail?.page?.entries ?? []).filter((e) => e !== entry && e !== count);
  const request = entry?.request;
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: Escape anywhere in the details goes back
    <div data-request-detail={requestId} onKeyDown={onEscape(onBack)} className="flex flex-col gap-3">
      <Header
        title={request ? t("请求 · {purpose}", { purpose: purposeLabel(request.purpose) }) : tc("请求", "one")}
        sub={requestId}
        depth={depth}
        onBack={onBack}
      />
      {detail?.status === "error" && <Failure message={detail.error ?? t("读取失败")} onRetry={() => void loadRequest(workspaceId, sessionId, requestId)} />}
      {(!detail || detail.status === "loading") && <Status>{t("正在读取请求…")}</Status>}
      {detail?.status === "ready" && !entry && (
        <p role="note" className="rounded-lg border border-line bg-canvas px-3 py-2 text-[11.5px] text-fg-3">
          {t("记录里没有这个请求：它可能还在进行，或者记录已被清理。")}
        </p>
      )}
      {request && entry && (
        <>
          {request.requestId === contextRequest && (
            <div
              data-context-match
              className="flex items-center justify-between rounded-lg border border-accent/30 bg-accent-softer px-3 py-2 text-[11.5px] text-fg-2"
            >
              {t("上下文面板显示的就是这次请求")}
              <LinkButton onClick={() => useUi.getState().setRightPanel(true, "context")}>{t("查看上下文")}</LinkButton>
            </div>
          )}
          <RequestFacts request={request} count={count?.kind === "token_count" ? count.tokenCount : request.tokenCount} />
          <MessageSources request={request} />
          <div className="flex flex-col gap-1.5">
            {request.parentRequestId && (
              <LinkButton onClick={() => onOpen({ type: "request", requestId: request.parentRequestId ?? "" })}>{t("上级请求")}</LinkButton>
            )}
            {requestTarget(request) && <LinkButton onClick={() => onConfigure(requestTarget(request) as ConfigureTarget)}>{t("在 Harness 中配置")}</LinkButton>}
          </div>
          {linked.length > 0 && (
            <section>
              <h4 className="mb-1.5 px-0.5 text-[11.5px] font-medium text-fg-3">{t("由这次请求产生")}</h4>
              <div className="overflow-hidden rounded-xl border border-line bg-canvas">
                {linked.map((e) => (
                  <LinkedRow key={e.cursor} entry={e} onOpen={onOpen} />
                ))}
              </div>
            </section>
          )}
          <Content entry={entry} workspaceId={workspaceId} sessionId={sessionId} />
        </>
      )}
    </div>
  );
}

function RequestFacts({ request, count }: { request: TraceRequestSummary; count?: TraceRequestSummary["tokenCount"] }) {
  const input = providerInputTokens(request);
  const usage = request.result?.usage;
  const rows: [string, ReactNode][] = [
    [
      tc("模型", "one"),
      request.model.requested && request.model.requested !== request.model.sent ? `${request.model.requested} → ${request.model.sent}` : request.model.sent,
    ],
    [t("协议"), request.protocol],
    [t("开始"), clockOf(request.startedAt)],
    [t("大小"), `${number(requestBytes(request))} B`],
    [
      t("估算输入"),
      t("≈{total}（系统 {system} · 工具 {tools} · 消息 {messages}）", {
        total: number(estimatedTokens(request)),
        system: number(request.system.tokens),
        tools: number(request.tools.tokens),
        messages: number(request.messages.tokens),
      }),
    ],
  ];
  if (count?.status === "counted")
    rows.push([
      t("提供方计数"),
      t("{total}（系统 {system} · 工具 {tools} · 消息 {messages}）", {
        total: number(count.total),
        system: number(count.system),
        tools: number(count.tools),
        messages: number(count.messages),
      }),
    ]);
  else if (count) rows.push([t("提供方计数"), count.status === "unsupported" ? t("提供方不支持计数") : t("计数失败")]);
  if (input !== undefined) rows.push([t("实际输入"), number(input)]);
  if (usage) {
    rows.push([t("输出"), number(usage.output_tokens)]);
    rows.push([t("缓存读取"), number(usage.cache_read_input_tokens ?? 0)]);
    rows.push([t("缓存写入"), number(usage.cache_creation_input_tokens ?? 0)]);
  }
  if (request.result) {
    const duration = seconds(request.result.durationMs);
    rows.push([
      t("用时"),
      request.result.firstEventMs !== undefined ? t("{duration}（首个事件 {first}）", { duration, first: seconds(request.result.firstEventMs) }) : duration,
    ]);
    rows.push([
      t("结果"),
      <span key="outcome" className={TONES[requestOutcome(request).tone]}>
        {requestOutcome(request).text}
        {!request.result.error && request.result.stopReason && <span className="ml-1.5 font-mono text-fg-3">{request.result.stopReason}</span>}
      </span>,
    ]);
    if (request.result.attempts > 1) rows.push([t("尝试"), tc("{count} 次", "count", { count: request.result.attempts })]);
  }
  rows.push([t("工具"), tc("{count} 个", "count", { count: request.tools.count })]);
  if (request.agent) rows.push([t("子 Agent"), `${request.agent.type} · ${request.agent.id}`]);
  if (request.turnId) rows.push([t("轮次"), request.turnId]);
  return <Facts rows={rows} />;
}

function MessageSources({ request }: { request: TraceRequestSummary }) {
  const sources = Object.entries(request.messages.bySource).filter((entry): entry is [string, { count: number; bytes: number; tokens: number }] => !!entry[1]);
  if (sources.length === 0) return null;
  return (
    <section>
      <h4 className="mb-1.5 px-0.5 text-[11.5px] font-medium text-fg-3">
        {t("消息来源")} <span className="font-normal">· {tc("{count} 条", "message", { count: request.messages.count })}</span>
      </h4>
      <div className="rounded-xl border border-line bg-canvas px-3 py-2">
        {sources.map(([source, value]) => (
          <div key={source} data-source={source} className="flex items-center gap-2 py-1 text-[11.5px]">
            <span className="flex-1 text-fg-2">{componentName(`message:${source}`)}</span>
            <span className="tabular text-fg-3">
              {tc("{count} 条", "message", { count: value.count })} · ≈{number(value.tokens)}
            </span>
          </div>
        ))}
      </div>
    </section>
  );
}

function LinkedRow({ entry, onOpen }: { entry: TraceEntry; onOpen: (screen: Screen) => void }) {
  if (entry.kind === "token_count") return null;
  const label =
    entry.kind === "request"
      ? `${purposeLabel(entry.request.purpose)} · ${requestSummary(entry.request)}`
      : `${decisionLabel(entry.decision.kind)} · ${decisionSummary(entry.decision)}`;
  return (
    <button
      type="button"
      data-linked={entry.kind === "request" ? `request:${entry.request.requestId}` : `decision:${entry.decision.decisionId}`}
      onClick={() => onOpen(entry.kind === "request" ? { type: "request", requestId: entry.request.requestId } : { type: "decision", entry })}
      className="flex w-full items-center gap-2 border-b border-line px-3 py-2 text-left last:border-b-0 hover:bg-surface-2/50"
    >
      {entry.kind === "request" ? <ArrowUpRight className="size-3.5 shrink-0 text-accent" /> : <GitBranch className="size-3.5 shrink-0 text-fg-3" />}
      <span className="min-w-0 flex-1 truncate text-[11.5px] text-fg-2">{label}</span>
      <ChevronRight className="size-3.5 shrink-0 text-fg-4" />
    </button>
  );
}

function Content({ entry, workspaceId, sessionId }: { entry: RequestEntry; workspaceId: string; sessionId: string }) {
  const requestId = entry.request.requestId;
  const content = useRequestDetail(workspaceId, sessionId, requestId)?.content;
  const loaded = content?.page?.entries.find((e): e is RequestEntry => e.kind === "request" && e.request.requestId === requestId);
  const status = loaded?.contentStatus ?? entry.contentStatus;
  const redaction = loaded?.redaction ?? entry.redaction;
  const canRead = status === "recorded" || status === "incomplete" || status === "omitted";
  return (
    <section data-content-status={status}>
      <h4 className="mb-1.5 px-0.5 text-[11.5px] font-medium text-fg-3">{t("正文")}</h4>
      <div className="flex flex-col gap-2 rounded-xl border border-line bg-canvas p-3 text-[11.5px]">
        <p className={cn(status === "incomplete" || status === "skipped" ? "text-warning" : "text-fg-2")}>{contentLabel(status)}</p>
        {redaction && (redaction.redactions > 0 || redaction.omitted > 0 || redaction.truncated > 0) && (
          <p data-redaction className="text-warning">
            {redactionText(redaction)}
          </p>
        )}
        {canRead && !content && (
          <Button size="sm" variant="secondary" onClick={() => void loadContent(workspaceId, sessionId, requestId, status === "omitted")}>
            {t("展开正文")}
          </Button>
        )}
        {content?.status === "loading" && <Status>{t("正在读取正文…")}</Status>}
        {content?.status === "error" && (
          <Failure message={content.error ?? t("读取失败")} onRetry={() => void loadContent(workspaceId, sessionId, requestId, status === "omitted")} />
        )}
        {content?.status === "ready" && loaded?.contentStatus === "omitted" && (
          <Button size="sm" variant="secondary" onClick={() => void loadContent(workspaceId, sessionId, requestId, true)}>
            {t("正文较大，按 8 MiB 上限读取")}
          </Button>
        )}
        {content?.status === "ready" && loaded?.content && (
          <>
            {loaded.content.endpoint && <p className="break-all font-mono text-[10.5px] text-fg-3">{loaded.content.endpoint}</p>}
            <Body label={t("请求正文")} value={loaded.content.body} missing={t("正文无法还原")} />
            {loaded.content.output !== undefined && <Body label={t("模型输出")} value={loaded.content.output} missing={t("输出没有完整写入")} />}
            <Button size="sm" variant="ghost" onClick={() => hideContent(workspaceId, sessionId, requestId)}>
              {t("收起正文")}
            </Button>
          </>
        )}
      </div>
    </section>
  );
}

function redactionText({ redactions, omitted, truncated }: NonNullable<RequestEntry["redaction"]>): string {
  if (omitted > 0 && truncated > 0) return t("写入前已脱敏 {redactions} 处，省略 {omitted} 项，截断 {truncated} 项。", { redactions, omitted, truncated });
  if (omitted > 0) return t("写入前已脱敏 {redactions} 处，省略 {omitted} 项。", { redactions, omitted });
  if (truncated > 0) return t("写入前已脱敏 {redactions} 处，截断 {truncated} 项。", { redactions, truncated });
  return t("写入前已脱敏 {redactions} 处。", { redactions });
}

function Body({ label, value, missing }: { label: string; value: unknown; missing: string }) {
  const [open, setOpen] = useState(true);
  if (value === null) return <p className="text-warning">{missing}</p>;
  const { text, cut } = bodyText(value);
  return (
    <div data-body={label}>
      <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className="mb-1 flex items-center gap-1 text-[11px] font-medium text-fg-2">
        <ChevronRight className={cn("size-3", open && "rotate-90")} />
        {label}
      </button>
      {open && (
        <>
          <pre className="scroll-thin max-h-[320px] overflow-auto whitespace-pre-wrap break-all rounded-lg bg-surface-2/60 p-2 font-mono text-[10.5px] leading-relaxed text-fg-2">
            {text}
          </pre>
          {cut && <p className="mt-1 text-[10.5px] text-fg-3">{t("只显示前 200,000 个字符。")}</p>}
        </>
      )}
    </div>
  );
}

function DecisionScreen({ entry, sessionId, depth, onBack, onOpen, onConfigure }: ScreenProps & { entry: DecisionEntry }) {
  const { decision } = entry;
  const target = decisionTarget(decision);
  const rows: [string, ReactNode][] = [
    [
      t("结果"),
      <span key="outcome">
        {outcomeLabel(decision.outcome)}
        {outcomeLabel(decision.outcome) !== decision.outcome && <span className="ml-1.5 font-mono text-fg-3">{decision.outcome}</span>}
      </span>,
    ],
    [
      t("做出决定的组件"),
      <span key="source" className="font-mono">
        {decision.source}
      </span>,
    ],
    [t("时间"), clockOf(decision.time)],
  ];
  if (decision.durationMs !== undefined) rows.push([t("用时"), seconds(decision.durationMs)]);
  if (decision.reason) rows.push([t("原因"), decision.reason]);
  if (decision.error)
    rows.push([
      t("错误"),
      <span key="error" className="text-danger">
        {decision.error}
      </span>,
    ]);
  if (decision.agent) rows.push([t("子 Agent"), `${decision.agent.type} · ${decision.agent.id}`]);
  if (decision.toolUseId)
    rows.push([
      t("工具调用"),
      <span key="tool" className="font-mono">
        {decision.toolUseId}
      </span>,
    ]);
  if (decision.input)
    rows.push([t("输入"), `${number(decision.input.bytes)} B · ${decision.input.hash}${decision.input.keys ? ` · ${decision.input.keys.join(", ")}` : ""}`]);
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: Escape anywhere in the details goes back
    <div data-decision-detail={decision.decisionId} onKeyDown={onEscape(onBack)} className="flex flex-col gap-3">
      <Header title={t("决定 · {kind}", { kind: decisionLabel(decision.kind) })} sub={decision.decisionId} depth={depth} onBack={onBack} />
      <p className="px-0.5 text-[12px] text-fg-2">{decisionSummary(decision)}</p>
      <Facts rows={rows} />
      <DetailFields decision={decision} />
      <div className="flex flex-col gap-1.5">
        {decision.parentRequestId && (
          <LinkButton onClick={() => onOpen({ type: "request", requestId: decision.parentRequestId ?? "" })}>{t("来源请求")}</LinkButton>
        )}
        {decision.requestId && <LinkButton onClick={() => onOpen({ type: "request", requestId: decision.requestId ?? "" })}>{t("它发出的请求")}</LinkButton>}
        {decision.toolUseId && !decision.agent && (
          <LinkButton onClick={() => useUi.getState().revealBlock(sessionId, decision.toolUseId ?? "")}>{t("在对话中查看")}</LinkButton>
        )}
        {target && <LinkButton onClick={() => onConfigure(target)}>{t("在 Harness 中配置")}</LinkButton>}
      </div>
    </div>
  );
}

function DetailFields({ decision }: { decision: DecisionRecord }) {
  const fields = Object.entries(decision.detail as unknown as Record<string, unknown>).filter(([, value]) => value !== undefined);
  return (
    <section>
      <h4 className="mb-1.5 flex items-center gap-1.5 px-0.5 text-[11.5px] font-medium text-fg-3">
        <History className="size-3" />
        {t("决定详情")}
      </h4>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 rounded-xl border border-line bg-canvas p-3 text-[11px]">
        {fields.map(([key, value]) => (
          <div key={key} data-detail={key} className="contents">
            <dt className="font-mono text-fg-3">{key}</dt>
            <dd className="min-w-0 break-all font-mono text-fg-2">{typeof value === "string" ? value : JSON.stringify(value)}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
