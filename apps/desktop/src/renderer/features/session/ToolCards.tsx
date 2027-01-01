import {
  Ban,
  Bot,
  Check,
  ChevronRight,
  CircleSlash,
  FilePen,
  FilePlus2,
  FileText,
  Globe,
  ListChecks,
  Plug,
  Search,
  SquareTerminal,
  TextSearch,
  Wrench,
  X,
} from "lucide-react";
import { type ReactNode, useRef } from "react";
import { t, tc } from "../../../shared/i18n";
import { useExpanded } from "../../state/expanded";
import { basename, dirname, duration, tokens } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import { failureSummary } from "../../agent/tools";
import type { ToolCall, ToolName } from "../../agent/viewModel";
import { cn, Spinner } from "../../design/primitives";
import { DiffStat, DiffView } from "./DiffView";
import { CopyButton, Markdown } from "./Markdown";
import { ThinkingBlock } from "./Messages";
import type { Activity, Item } from "./conversationItems";

const ICONS: Record<ToolName, typeof FileText> = {
  Read: FileText,
  Write: FilePlus2,
  Edit: FilePen,
  Bash: SquareTerminal,
  Grep: TextSearch,
  Glob: Search,
  WebFetch: Globe,
  WebSearch: Globe,
  Task: Bot,
  TodoWrite: ListChecks,
  mcp: Plug,
  other: Wrench,
};

/** What a compact row says the call is doing, or did. */
function verbOf(name: ToolName, running: boolean): string {
  if (running) {
    return {
      Read: t("正在读取"),
      Write: t("正在创建"),
      Edit: t("正在编辑"),
      Bash: t("正在运行"),
      Grep: t("正在搜索"),
      Glob: t("正在查找"),
      WebFetch: t("正在抓取"),
      WebSearch: t("正在搜索网页"),
      Task: t("子 Agent 工作中"),
      TodoWrite: t("正在更新"),
      mcp: t("正在调用"),
      other: t("正在调用"),
    }[name];
  }
  return {
    Read: tc("读取", "done"),
    Write: tc("创建", "done"),
    Edit: tc("编辑", "done"),
    Bash: tc("运行", "done"),
    Grep: tc("搜索", "done"),
    Glob: tc("查找", "done"),
    WebFetch: tc("抓取", "done"),
    WebSearch: tc("搜索网页", "done"),
    Task: t("子 Agent"),
    TodoWrite: tc("更新", "done"),
    mcp: tc("调用", "done"),
    other: tc("调用", "done"),
  }[name];
}

function Elapsed({ tool }: { tool: ToolCall }) {
  const running = tool.status === "running" && !tool.waitingLabel;
  const now = useNow(running, 100);
  if (running && !tool.startedAt) return null;
  const ms = running ? now - tool.startedAt : (tool.durationMs ?? 0);
  if (!running && !ms) return null;
  if (!running && ms < 1000) return <span className="tabular shrink-0 text-[11.5px] text-fg-3">{ms}ms</span>;
  return <span className="tabular shrink-0 text-[11.5px] text-fg-3">{duration(ms)}</span>;
}

export function StatusMark({ status }: { status: ToolCall["status"] }) {
  switch (status) {
    case "running":
      return <Spinner className="size-3.5 text-accent" />;
    case "success":
      return <Check className="size-3.5 text-success" strokeWidth={2.5} />;
    case "error":
      return <X className="size-3.5 text-danger" strokeWidth={2.5} />;
    case "denied":
      return (
        <span className="flex items-center gap-1 text-[11.5px] text-danger">
          <Ban className="size-3.5" />
          {t("已拒绝")}
        </span>
      );
    case "interrupted":
      return (
        <span className="flex items-center gap-1 text-[11.5px] text-warning">
          <CircleSlash className="size-3.5" />
          {t("已中断")}
        </span>
      );
  }
}

function Path({ path, className }: { path: string; className?: string }) {
  const dir = dirname(path);
  return (
    <span className={cn("min-w-0 truncate font-mono text-[12.5px]", className)}>
      {dir && <span className="text-fg-3">{dir}/</span>}
      <span className="text-fg">{basename(path)}</span>
    </span>
  );
}

function Collapse({ open, children }: { open: boolean; children: ReactNode }) {
  return open ? <div className="overflow-hidden">{children}</div> : null;
}

/** Only explicitly opened details own a scrollbar. Keep the exit control in view. */
function ToolDetails({ tool, close, children }: { tool: ToolCall; close: () => void; children?: ReactNode }) {
  const content = tool.output ?? tool.rawOutput;
  const details = useRef<HTMLDivElement>(null);
  const collapse = () => {
    details.current?.parentElement?.querySelector<HTMLElement>("button[aria-expanded]")?.focus({ preventScroll: true });
    close();
  };
  return (
    <div ref={details} className="my-1 overflow-hidden rounded-lg border border-line bg-surface">
      <div className="flex items-center gap-2 border-b border-line px-3 py-1 text-[11.5px] text-fg-3">
        <span className="mr-auto">{tool.diff ? t("改动详情") : t("工具输出")}</span>
        {content && <CopyButton text={tool.rawOutput ?? content} label={t("复制原始输出")} />}
        <button type="button" className="rounded px-2 py-1 hover:bg-surface-2 hover:text-fg" onClick={collapse}>
          {t("收起")}
        </button>
      </div>
      <section
        data-tool-output
        className="scroll-thin max-h-[min(42vh,22rem)] overflow-auto"
        aria-label={tool.target || t("工具输出")}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: The scroll region supports keyboard scrolling and Escape to close.
        tabIndex={0}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            collapse();
          }
        }}
      >
        {children}
        {tool.rawOutput && tool.output && (
          <details className="border-t border-line px-3 py-2 text-xs text-fg-3">
            <summary className="cursor-pointer">{t("查看原始输出")}</summary>
            <pre className="mt-2 whitespace-pre-wrap break-all font-mono text-fg-2">{tool.rawOutput}</pre>
          </details>
        )}
      </section>
    </div>
  );
}

function Failure({ tool }: { tool: ToolCall }) {
  if (tool.status !== "error") return null;
  const reason = failureSummary(tool);
  return (
    <p className="truncate py-0.5 pl-[22px] text-xs text-danger" title={reason}>
      {t("执行失败")}
      {reason && <span className="ml-2 text-fg-2">{reason}</span>}
    </p>
  );
}

/* ------------------------------------------------------------------ */
/* Compact rows: reads, searches, fetches                              */
/* ------------------------------------------------------------------ */

export function ToolRow({ tool, nested }: { tool: ToolCall; nested?: boolean }) {
  const [open, setOpen] = useExpanded(`row:${tool.id}`, false);
  const Icon = ICONS[tool.name];
  const verb = tool.waitingLabel ?? tool.action ?? verbOf(tool.name, tool.status === "running");
  const expandable = !!tool.output;
  const isPath = tool.name === "Read";

  return (
    <div>
      <button
        type="button"
        aria-expanded={expandable ? open : undefined}
        disabled={!expandable}
        onClick={() => setOpen((v) => !v)}
        className={cn(
          "group/row flex h-7 w-full min-w-0 items-center gap-2 rounded-lg text-left text-[13px] transition-colors",
          nested ? "px-2" : "-mx-2 w-[calc(100%+16px)] px-2",
          expandable && "hover:bg-surface-2/70",
        )}
      >
        <Icon className="size-[14px] shrink-0 text-fg-3" />
        <span
          title={tool.action ? tool.label : undefined}
          className={cn("shrink-0", tool.status === "running" && !tool.waitingLabel ? "text-shimmer font-medium" : "text-fg-2")}
        >
          {verb}
        </span>
        {tool.label && !tool.action && (
          <span className="max-w-32 truncate font-mono text-[12.5px] text-fg-2">{tool.server ? `${tool.server} · ${tool.label}` : tool.label}</span>
        )}
        {isPath ? <Path path={tool.target} /> : <span className="min-w-0 truncate font-mono text-[12.5px] text-fg">{tool.target}</span>}
        {tool.summary && <span className="shrink-0 text-[12px] text-fg-3">{tool.summary}</span>}
        <span className="flex-1" />
        {!tool.waitingLabel && <Elapsed tool={tool} />}
        {!tool.waitingLabel && tool.status !== "success" && <StatusMark status={tool.status} />}
        {expandable && <ChevronRight className={cn("size-3.5 shrink-0 text-fg-4 transition-transform group-hover/row:text-fg-3", open && "rotate-90")} />}
      </button>
      <Failure tool={tool} />
      {open && (
        <ToolDetails tool={tool} close={() => setOpen(false)}>
          <pre className="px-3 py-2 font-mono text-[11.5px] leading-[1.7] text-fg-2">{tool.output}</pre>
        </ToolDetails>
      )}
    </div>
  );
}

function GroupSummary({ tools }: { tools: ToolCall[] }) {
  const commands = tools[0]!.name === "Bash";
  const recovered = tools.filter((tool) => tool.status === "error").length;
  const completed = tools.filter((tool) => tool.status === "success");
  const files = completed.filter((tool) => tool.name === "Read").length;
  const searches = completed.filter((tool) => tool.name === "Grep" || tool.name === "Glob").length;
  const web = completed.filter((tool) => tool.name === "WebFetch" || tool.name === "WebSearch").length;
  const parts = [
    files && t("{count} 个文件", { count: files }),
    searches && t("{count} 次搜索", { count: searches }),
    web && t("{count} 个网页", { count: web }),
  ]
    .filter(Boolean)
    .join(t("，"));
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      <span className="font-medium text-fg-2">{commands ? t("已执行 {count} 条命令", { count: completed.length }) : t("已探索")}</span>
      {!commands && <span className="text-fg-3">{parts}</span>}
      {recovered > 0 && <span className="text-xs text-success">{t("{count} 次失败后重试成功", { count: recovered })}</span>}
    </span>
  );
}

function ActivitySummary({ item, open }: { item: Activity; open: boolean }) {
  const { commands, reads, searches, failures, latestFailure } = item;
  const parts = [
    commands && t("已执行 {count} 条命令", { count: commands }),
    reads && t("{count} 次读取", { count: reads }),
    searches && t("{count} 次搜索", { count: searches }),
  ].filter(Boolean);
  const reason = !open && latestFailure && (failureSummary(latestFailure) || latestFailure.summary);
  return (
    <span className="min-w-0">
      <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="font-medium text-fg-2">{parts.join(t("，"))}</span>
        {failures > 0 && <span className="text-xs font-medium text-danger">{t("{count} 次失败", { count: failures })}</span>}
      </span>
      {reason && (
        <span className="mt-0.5 block truncate text-xs text-fg-3" title={reason}>
          {t("最近一次失败")} · {reason}
        </span>
      )}
    </span>
  );
}

export function ToolGroup({ item }: { item: Exclude<Item, { kind: "block" }> }) {
  const [open, setOpen] = useExpanded("group", false);
  const entries = item.kind === "activity" ? item.entries : item.tools;
  const type = item.kind === "activity" ? "activity" : item.tools[0]!.name === "Bash" ? "commands" : "explore";
  const Icon = type === "activity" ? ListChecks : type === "commands" ? SquareTerminal : Search;
  return (
    <div data-tool-group={type}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="group/row -mx-2 flex min-h-8 w-[calc(100%+16px)] items-center gap-2 rounded-lg px-2 py-1 text-left text-[13px] transition-colors hover:bg-surface-2/70"
      >
        <Icon className="size-[14px] shrink-0 text-fg-3" />
        {item.kind === "activity" ? <ActivitySummary item={item} open={open} /> : <GroupSummary tools={item.tools} />}
        <ChevronRight className={cn("size-3.5 shrink-0 text-fg-4 transition-transform group-hover/row:text-fg-3", open && "rotate-90")} />
      </button>
      {open && (
        <div className="ml-[7px] mt-1 space-y-0.5 border-l border-line pl-3">
          {entries.map((entry, index) => (
            <div
              key={`${index}/${entry.id}`}
              data-call={"kind" in entry ? undefined : entry.id}
              data-hint={"kind" in entry ? entry.id : undefined}
              tabIndex={-1}
              className="rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-accent-line"
            >
              {"kind" in entry ? (
                <ThinkingBlock block={entry} />
              ) : entry.name === "Bash" ? (
                <BashCard tool={entry} />
              ) : (
                <ToolRow tool={entry} nested={type !== "activity"} />
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Cards: edits, commands, sub-agents                                  */
/* ------------------------------------------------------------------ */

function CardShell({ header, children, className }: { header: ReactNode; children?: ReactNode; className?: string }) {
  return (
    <div className={cn("overflow-hidden rounded-xl border border-line bg-surface", className)}>
      {header}
      {children}
    </div>
  );
}

export function EditCard({ tool }: { tool: ToolCall }) {
  const lines = tool.diff ?? [];
  const [open, setOpen] = useExpanded(`edit:${tool.id}`, tool.status === "running");
  const Icon = ICONS[tool.name];
  const verb = tool.name === "Write" ? tc("新建", "file") : t("编辑");
  return (
    <CardShell
      header={
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className={cn(
            "flex h-9 w-full items-center gap-2 px-3 text-left transition-colors hover:bg-surface-2/50",
            open && lines.length > 0 && "border-b border-line",
          )}
        >
          <Icon className="size-[14px] shrink-0 text-fg-3" />
          <span className={cn("shrink-0 text-[13px]", tool.status === "running" && !tool.waitingLabel ? "text-shimmer font-medium" : "text-fg-2")}>{verb}</span>
          {tool.label && <span className="truncate font-mono text-xs text-fg-3">{tool.label}</span>}
          <Path path={tool.target} />
          {!tool.waitingLabel && <Elapsed tool={tool} />}
          <DiffStat added={tool.added} removed={tool.removed} className="ml-1" />
          <span className="flex-1" />
          {tool.waitingLabel ? <span className="text-xs text-fg-3">{tool.waitingLabel}</span> : <StatusMark status={tool.status} />}
          <ChevronRight className={cn("size-3.5 text-fg-4 transition-transform", open && "rotate-90")} />
        </button>
      }
    >
      <Failure tool={tool} />
      {open && tool.status === "running" ? (
        <DiffView lines={lines} className="py-1.5" />
      ) : (
        open && (
          <ToolDetails tool={tool} close={() => setOpen(false)}>
            {lines.length > 0 && <DiffView lines={lines} className="py-1.5" />}
            {(tool.output || tool.rawOutput) && (
              <pre className="whitespace-pre-wrap break-all px-3 py-2 font-mono text-xs text-fg-2">{tool.output ?? tool.rawOutput}</pre>
            )}
          </ToolDetails>
        )
      )}
    </CardShell>
  );
}

function colorLine(line: string): string {
  if (/^\s*✓|passed|^\s*ok\b/.test(line)) return "text-success";
  if (/^\s*✗|failed(?! ·)|error|Error/.test(line) && !/0 failed/.test(line)) return "text-danger";
  if (/^>/.test(line)) return "text-fg-3";
  if (/^\S+$/.test(line) && line.length < 14) return "text-fg font-medium";
  return "text-fg-2";
}

export function BashCard({ tool }: { tool: ToolCall }) {
  const running = tool.status === "running" && !tool.waitingLabel;
  const [open, setOpen] = useExpanded(`bash:${tool.id}`, false);
  const output = tool.output ?? tool.rawOutput;
  return (
    <div data-command={tool.id}>
      <div className="group/bash -mx-2 flex min-h-8 items-center gap-2 rounded-lg pl-2 pr-1 hover:bg-surface-2/70">
        <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className="flex min-h-8 min-w-0 flex-1 items-center gap-2 text-left">
          <SquareTerminal className="size-[14px] shrink-0 text-fg-3" />
          {tool.label && <span className="max-w-32 truncate font-mono text-xs text-fg-3">{tool.label}</span>}
          <span className={cn("shrink-0 text-[12.5px]", running ? "text-shimmer font-medium" : "text-fg-2")}>
            {tool.waitingLabel ?? verbOf(tool.name, running)}
          </span>
          <span title={tool.target} className="min-w-0 truncate font-mono text-[12.5px] text-fg">
            {tool.target}
          </span>
          <ChevronRight className={cn("size-3.5 shrink-0 text-fg-4 transition-transform group-hover/bash:text-fg-3", open && "rotate-90")} />
        </button>
        {!tool.waitingLabel && <Elapsed tool={tool} />}
        {tool.summary && <span className="shrink-0 text-[11.5px] text-fg-3">{tool.summary}</span>}
        {!tool.waitingLabel && tool.status !== "success" && <StatusMark status={tool.status} />}
        <CopyButton text={tool.target} label={t("复制命令")} className="opacity-0 focus-visible:opacity-100 group-hover/bash:opacity-100" />
      </div>
      <Failure tool={tool} />
      {open && (
        <ToolDetails tool={tool} close={() => setOpen(false)}>
          <div className="px-3.5 py-2.5 font-mono text-[11.75px] leading-[1.75]">
            <div className="mb-1 whitespace-pre-wrap break-all text-fg-3">$ {tool.target}</div>
            {output?.split("\n").map((line, i) => (
              <div key={i} className={cn("whitespace-pre", colorLine(line))}>
                {line || " "}
              </div>
            ))}
            {running && <span className="stream-caret inline-block" />}
          </div>
        </ToolDetails>
      )}
    </div>
  );
}

export function TaskCard({ tool }: { tool: ToolCall }) {
  const agent = tool.agent;
  const running = tool.status === "running" && !tool.waitingLabel;
  const [open, setOpen] = useExpanded(`task:${tool.id}`, true);
  if (!agent) return null;
  const done = agent.steps.filter((s) => s.done).length;

  return (
    <CardShell
      header={
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="flex w-full items-center gap-3 px-3 py-2.5 text-left transition-colors hover:bg-surface-2/50"
        >
          <span className="relative flex size-7 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent">
            <Bot className="size-4" />
            {running && <span className="absolute -right-0.5 -top-0.5 size-2 rounded-full bg-accent ring-2 ring-surface animate-pulse" />}
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1.5 text-[11.5px] font-medium text-fg-3">
              {t("子 Agent")}
              <span className="rounded bg-surface-3 px-1 py-px font-mono text-[10.5px] text-fg-2">{agent.type}</span>
              {agent.tokens && tool.status === "success" && <span className="tabular">· {tokens(agent.tokens)} tokens</span>}
            </span>
            <span className={cn("block truncate text-[13px]", running ? "text-shimmer font-medium" : "text-fg")}>{tool.target}</span>
          </span>
          {tool.waitingLabel ? (
            <span className="text-xs text-fg-3">{tool.waitingLabel}</span>
          ) : (tool.status === "running" || tool.status === "success") && agent.steps.length > 0 ? (
            <span className="tabular text-[11.5px] text-fg-3">
              {done}/{agent.steps.length}
            </span>
          ) : tool.status === "running" || tool.status === "success" ? (
            // The Agent reports a count of tool calls rather than a step list.
            agent.toolUses !== undefined && (
              <span className="tabular text-[11.5px] text-fg-3">
                {t("{count} 次工具调用", { count: agent.toolUses })}
                {running && agent.lastTool ? ` · ${agent.lastTool}` : ""}
              </span>
            )
          ) : (
            <StatusMark status={tool.status} />
          )}
          {!tool.waitingLabel && <Elapsed tool={tool} />}
          <ChevronRight className={cn("size-3.5 text-fg-4 transition-transform", open && "rotate-90")} />
        </button>
      }
    >
      <Collapse open={open}>
        <div className="border-t border-line px-3 pb-3 pt-2.5">
          <ol className="flex flex-col gap-1.5 pl-1">
            {agent.steps.map((step, i) => {
              const active = running && !step.done && agent.steps.slice(0, i).every((s) => s.done);
              return (
                <li key={step.label} className="flex items-center gap-2.5 text-[12.5px]">
                  <span
                    className={cn(
                      "flex size-4 items-center justify-center rounded-full border",
                      step.done ? "border-transparent bg-success/15 text-success" : active ? "border-accent-line" : "border-line-strong",
                    )}
                  >
                    {step.done ? (
                      <Check className="size-2.5" strokeWidth={3} />
                    ) : active ? (
                      <span className="size-1.5 animate-pulse rounded-full bg-accent" />
                    ) : null}
                  </span>
                  <span className={cn(step.done ? "text-fg-2" : active ? "text-fg" : "text-fg-3")}>{step.label}</span>
                </li>
              );
            })}
          </ol>
          {agent.result && tool.status === "success" && (
            <div className="mt-3 rounded-lg border border-line bg-canvas px-3 py-2.5">
              <div className="mb-1 text-[11px] font-medium text-fg-3">{t("结论")}</div>
              <Markdown text={agent.result} className="text-[13px] [--chat-size:13px] [--chat-leading:1.65]" />
            </div>
          )}
        </div>
      </Collapse>
    </CardShell>
  );
}

export function ToolBlock({ tool }: { tool: ToolCall }) {
  if (tool.name === "Edit" || tool.name === "Write") return <EditCard tool={tool} />;
  if (tool.name === "Bash") return <BashCard tool={tool} />;
  if (tool.name === "Task") return <TaskCard tool={tool} />;
  return <ToolRow tool={tool} />;
}
