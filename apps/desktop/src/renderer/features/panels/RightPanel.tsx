import { Bot, Check, ChevronRight, Circle, FileMinus2, FilePen, FilePlus2, Plug, Square, Undo2, X } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { type ReactNode, useMemo, useState } from "react";
import { t } from "../../../shared/i18n";
import { changesOf } from "../../agent/projector/derive";
import type { SessionView } from "../../agent/projector/session";
import type { FileChange } from "../../agent/viewModel";
import { cn, IconButton, Spinner, Tooltip } from "../../design/primitives";
import { basename, dirname, relativeTime } from "../../lib/format";
import { tx } from "../../lib/i18n";
import { requestRewind, stopBackgroundAgent } from "../../state/actions";
import { useCustomize } from "../../state/customize";
import { useActiveView } from "../../state/sessions";
import { type RightTab, useUi } from "../../state/ui";
import { ContextTab } from "../requests/ContextTab";
import { DiffStat, DiffView } from "../session/DiffView";
import { TimelineTab } from "../timeline/TimelineTab";

function tabs(): { id: RightTab; label: string }[] {
  return [
    { id: "changes", label: t("改动") },
    { id: "tasks", label: t("任务") },
    { id: "context", label: t("上下文") },
    { id: "timeline", label: t("时间线") },
    { id: "agents", label: t("后台") },
  ];
}

function Empty({ icon, title, hint }: { icon: ReactNode; title: string; hint: string }) {
  return (
    <div className="flex flex-col items-center justify-center px-8 py-16 text-center">
      <span className="mb-3 flex size-10 items-center justify-center rounded-xl border border-line bg-surface text-fg-3 [&_svg]:size-[18px]">{icon}</span>
      <div className="text-[13px] font-medium text-fg-2">{title}</div>
      <div className="mt-1 text-[12px] leading-[1.6] text-fg-3">{hint}</div>
    </div>
  );
}

/** `text` with its first `part` set in `className`, e.g. the count of a translated "{count} files". */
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

function ChangeRow({ change }: { change: FileChange }) {
  const [open, setOpen] = useState(false);
  const Icon = change.kind === "added" ? FilePlus2 : change.kind === "deleted" ? FileMinus2 : FilePen;
  return (
    <div className="border-b border-line last:border-b-0">
      <button type="button" onClick={() => setOpen((v) => !v)} className="group flex h-10 w-full items-center gap-2 px-3 text-left hover:bg-surface-2/50">
        <ChevronRight className={cn("size-3.5 shrink-0 text-fg-4 transition-transform", open && "rotate-90")} />
        <Icon className={cn("size-3.5 shrink-0", change.kind === "added" ? "text-success" : change.kind === "deleted" ? "text-danger" : "text-fg-3")} />
        <span className="min-w-0 flex-1 truncate">
          <span className="font-mono text-[12.5px] text-fg">{basename(change.path)}</span>
          <span className="ml-1.5 font-mono text-[11px] text-fg-3">{dirname(change.path)}</span>
        </span>
        <DiffStat added={change.added} removed={change.removed} />
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div initial={{ height: 0 }} animate={{ height: "auto" }} exit={{ height: 0 }} transition={{ duration: 0.2 }} className="overflow-hidden">
            <div className="border-t border-line bg-surface">
              <DiffView lines={change.diff} collapseAfter={18} className="py-1 text-[11.5px]" />
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

function ChangesTab({ changes, sessionId, busy }: { changes: FileChange[]; sessionId: string; busy: boolean }) {
  if (changes.length === 0) {
    return <Empty icon={<FilePen />} title={t("还没有文件改动")} hint={t("Agent 编辑或创建文件后，改动会汇总在这里。命令行里改的文件不会出现在这里。")} />;
  }
  const added = changes.reduce((n, c) => n + c.added, 0);
  const removed = changes.reduce((n, c) => n + c.removed, 0);
  return (
    <div className="p-3">
      <div className="mb-2.5 flex items-center justify-between px-0.5">
        <div className="text-[12.5px] text-fg-2">
          {emphasize(t("{count} 个文件", { count: changes.length }), String(changes.length), "font-medium text-fg")}
          <DiffStat added={added} removed={removed} className="ml-2" />
        </div>
        <Tooltip content={busy ? t("这一轮结束后再回退") : t("撤销本会话的全部文件改动")}>
          <span>
            <IconButton size="sm" aria-label={t("全部回退")} disabled={busy} onClick={() => requestRewind(sessionId, null, "files")}>
              <Undo2 />
            </IconButton>
          </span>
        </Tooltip>
      </div>
      <div className="overflow-hidden rounded-xl border border-line bg-canvas">
        {changes.map((c) => (
          <ChangeRow key={c.path} change={c} />
        ))}
      </div>
    </div>
  );
}

interface TaskRow {
  id: string;
  label: string;
  status: "pending" | "in_progress" | "completed";
}

function TasksTab({ view }: { view: SessionView }) {
  const rows: TaskRow[] =
    view.taskMode === "task"
      ? view.tasks.map((task) => ({
          id: task.id,
          label: task.status === "in_progress" ? (task.activeForm ?? task.subject) : task.subject,
          status: task.status,
        }))
      : view.todos.map((todo, i) => ({ id: String(i), label: todo.status === "in_progress" ? todo.activeForm : todo.content, status: todo.status }));
  if (rows.length === 0) {
    return <Empty icon={<Check />} title={t("没有任务清单")} hint={t("复杂的任务开始前，Agent 会先列出步骤，执行时在这里实时更新进度。")} />;
  }
  const done = rows.filter((row) => row.status === "completed").length;
  return (
    <div className="p-3">
      <div className="mb-3 px-0.5">
        <div className="mb-1.5 flex items-center justify-between text-[12.5px]">
          <span className="text-fg-2">{tx("已完成 {done} / {total}", { done: <span className="font-medium text-fg">{done}</span>, total: rows.length })}</span>
          <span className="tabular text-fg-3">{Math.round((done / rows.length) * 100)}%</span>
        </div>
        <div className="h-1 overflow-hidden rounded-full bg-surface-3">
          <motion.div
            className="h-full rounded-full bg-accent"
            animate={{ width: `${(done / rows.length) * 100}%` }}
            transition={{ duration: 0.5, ease: [0.16, 1, 0.3, 1] }}
          />
        </div>
      </div>
      <ol className="flex flex-col gap-0.5">
        {rows.map((row) => (
          <li key={row.id} className={cn("flex items-start gap-2.5 rounded-lg px-2 py-2", row.status === "in_progress" && "bg-accent-softer")}>
            <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center">
              {row.status === "completed" ? (
                <span className="flex size-4 items-center justify-center rounded-full bg-success/15 text-success">
                  <Check className="size-2.5" strokeWidth={3} />
                </span>
              ) : row.status === "in_progress" ? (
                <Spinner className="size-3.5 text-accent" />
              ) : (
                <Circle className="size-3.5 text-fg-4" />
              )}
            </span>
            <span
              className={cn(
                "text-[13px] leading-[1.5]",
                row.status === "completed" ? "text-fg-3 line-through decoration-fg-4" : row.status === "in_progress" ? "font-medium text-fg" : "text-fg-2",
              )}
            >
              {row.label}
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}

function AgentsTab({ view }: { view: SessionView }) {
  const openCustomize = useCustomize((s) => s.openCustomize);
  const inventory = useCustomize((s) => s.inventories[view.workspaceId]);
  const servers = (inventory?.mcpServers ?? []).filter((s) => s.enabled || s.status === "failed" || s.status === "awaiting_approval");
  return (
    <div className="flex flex-col gap-4 p-3">
      <section>
        <h4 className="mb-1.5 px-0.5 text-[11.5px] font-medium text-fg-3">{t("后台 Agent")}</h4>
        {view.backgroundAgents.length === 0 ? (
          <div className="rounded-xl border border-dashed border-line px-4 py-5 text-center text-[12px] leading-[1.6] text-fg-3">
            {t("让 Agent 在后台跑长任务时，进度会显示在这里，完成后自动唤醒会话。")}
          </div>
        ) : (
          <div className="overflow-hidden rounded-xl border border-line bg-canvas">
            {view.backgroundAgents.map((a) => (
              <div key={a.agentId} className="group flex items-center gap-3 border-b border-line px-3 py-2.5 last:border-b-0">
                <span className="flex size-7 items-center justify-center rounded-lg bg-accent-soft text-accent">
                  <Bot className="size-3.5" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[12.5px] text-fg">{a.description || a.prompt.slice(0, 60)}</span>
                  <span className="block text-[11px] text-fg-3">
                    {a.teammateName ?? a.agentType} · {t("{count} 次工具调用", { count: a.toolUseCount })} · {relativeTime(Date.parse(a.startedAt))}
                  </span>
                </span>
                {a.status === "running" ? (
                  <>
                    <Spinner className="text-accent group-hover:hidden" />
                    <Tooltip content={t("停止")}>
                      <IconButton
                        size="sm"
                        className="hidden group-hover:flex"
                        aria-label={t("停止")}
                        onClick={() => void stopBackgroundAgent(view.id, a.agentId)}
                      >
                        <Square className="!size-3 fill-current" />
                      </IconButton>
                    </Tooltip>
                  </>
                ) : a.status === "completed" ? (
                  <Check className="size-3.5 text-success" />
                ) : (
                  <X className="size-3.5 text-danger" />
                )}
              </div>
            ))}
          </div>
        )}
      </section>
      <section>
        <div className="mb-1.5 flex items-center justify-between px-0.5">
          <h4 className="text-[11.5px] font-medium text-fg-3">{t("MCP 服务器")}</h4>
          <button type="button" onClick={() => openCustomize("mcp")} className="text-[11.5px] text-fg-3 hover:text-fg">
            {t("管理")}
          </button>
        </div>
        {servers.length === 0 ? (
          <div className="flex items-center gap-2.5 rounded-xl border border-dashed border-line px-3 py-3 text-[12px] text-fg-3">
            <Plug className="size-3.5 shrink-0" />
            {t("这个工作区没有连接 MCP 服务器。")}
          </div>
        ) : (
          <div className="overflow-hidden rounded-xl border border-line bg-canvas">
            {servers.map((s) => (
              <div key={s.id} className="flex h-10 items-center gap-2.5 border-b border-line px-3 last:border-b-0">
                <Plug className="size-3.5 text-fg-3" />
                <span className="flex-1 truncate font-mono text-[12.5px] text-fg">{s.name}</span>
                <span className="text-[11.5px] text-fg-3">
                  {s.status === "connected"
                    ? t("{count} 个工具", { count: s.tools.length })
                    : s.status === "failed"
                      ? t("连接失败")
                      : s.status === "pending"
                        ? t("连接中")
                        : t("等待批准")}
                </span>
                <span className={cn("size-1.5 rounded-full", s.status === "connected" ? "bg-success" : s.status === "failed" ? "bg-danger" : "bg-warning")} />
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

export function RightPanel() {
  const view = useActiveView();
  const tab = useUi((s) => s.rightTab);
  const setRightPanel = useUi((s) => s.setRightPanel);
  const changes = useMemo(() => (view ? changesOf(view) : []), [view]);
  if (!view) return null;

  const rows = view.taskMode === "task" ? view.tasks : view.todos;
  const badge: Partial<Record<RightTab, number>> = {
    changes: changes.length,
    tasks: rows.filter((row) => row.status !== "completed").length,
    agents: view.backgroundAgents.filter((a) => a.status === "running").length,
  };

  return (
    <aside aria-label={t("详情面板")} className="flex h-full w-[360px] shrink-0 flex-col border-l border-line bg-surface/40">
      <div className="drag titlebar-end flex h-[52px] shrink-0 items-center gap-1 border-b border-line px-2.5">
        <div role="tablist" className="no-drag flex flex-1 items-center gap-0.5 rounded-[10px] bg-surface-2/70 p-[3px]">
          {tabs().map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={tab === item.id}
              onClick={() => setRightPanel(true, item.id)}
              className={cn(
                "relative flex h-[26px] flex-1 items-center justify-center gap-1.5 rounded-[7px] text-[12.5px] font-medium transition-colors",
                tab === item.id ? "text-fg" : "text-fg-3 hover:text-fg-2",
              )}
            >
              {tab === item.id && (
                <motion.span
                  layoutId="right-tab"
                  className="absolute inset-0 rounded-[7px] bg-canvas shadow-[0_1px_2px_rgb(0_0_0/0.12),0_0_0_1px_var(--line)]"
                  transition={{ type: "spring", bounce: 0.15, duration: 0.35 }}
                />
              )}
              <span className="relative">{item.label}</span>
              {!!badge[item.id] && <span className="tabular relative rounded-full bg-accent-soft px-1.5 text-[10.5px] text-accent">{badge[item.id]}</span>}
            </button>
          ))}
        </div>
      </div>
      <div data-context-viewport={tab === "context" ? "" : undefined} className="scroll-thin min-h-0 flex-1 overflow-y-auto">
        <AnimatePresence mode="wait" initial={false}>
          <motion.div key={tab} initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.16 }}>
            {tab === "changes" && <ChangesTab changes={changes} sessionId={view.id} busy={view.busy} />}
            {tab === "tasks" && <TasksTab view={view} />}
            {tab === "context" && <ContextTab view={view} />}
            {tab === "timeline" && <TimelineTab key={view.id} view={view} />}
            {tab === "agents" && <AgentsTab view={view} />}
          </motion.div>
        </AnimatePresence>
      </div>
    </aside>
  );
}
