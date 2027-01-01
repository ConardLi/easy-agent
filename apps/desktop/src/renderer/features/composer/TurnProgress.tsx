import { ChevronDown, ListChecks, Pause, Play, Square } from "lucide-react";
import type { SessionProgress } from "../../../shared/agent";
import { shown, t } from "../../../shared/i18n";
import { agent, describeError } from "../../agent/client";
import { waitingLabel, type SessionView } from "../../agent/projector/session";
import { cancelTask } from "../../state/queue";
import { useUi } from "../../state/ui";
import { progressAction } from "./progressAction";

type Step = SessionProgress["steps"][number];

function stateLabel(state: Step["state"]): string {
  switch (state) {
    case "queued":
      return t("尚未执行");
    case "checking":
      return t("正在检查权限");
    case "running":
      return t("执行中");
    case "completed":
      return t("已完成");
    case "denied":
      return t("已拒绝");
    case "failed":
      return t("执行失败");
    case "cancelled":
      return t("已取消");
    case "interrupted":
      return t("已中断，结果未确认");
  }
}

function current(p: SessionProgress, view: SessionView): string {
  if (p.state === "cancelled") return t("任务已取消");
  if (p.state === "cancelling") return t("正在取消任务");
  if (p.state === "failed") return t("任务未完成");
  if (p.state === "completed") return t("本轮已结束");
  const reason = p.waiting.length ? (p.waiting.includes("question") ? t("等待你的回答") : t("等待批准")) : "";
  if (p.state === "paused") return reason ? t("已暂停，{reason}", { reason }) : t("已暂停");
  if (reason) return reason;
  const tools = p.steps.filter((s) => s.state === "running");
  if (tools.length > 1) return t("正在并行执行 {count} 个工具", { count: tools.length });
  if (tools[0]) return progressAction(view, tools[0]);
  if (p.steps.some((s) => s.state === "checking")) return t("正在检查权限");
  if (p.models) return view.retrying ? shown(view.retrying) : t("等待模型完成响应");
  if (p.background) return t("后台任务执行中");
  return t("准备下一步");
}

export function TurnProgress({ view, open, toggle }: { view: SessionView; open: boolean; toggle: () => void }) {
  const p = view.progress;
  if (!p) return null;
  const paused = p.state === "paused";
  const active = paused || p.state === "running";
  const stopped = p.state === "cancelled" || p.state === "cancelling";
  if (!active && !open && !(stopped && p.steps.length)) return null;
  // The session protocol keeps all active steps but only a recent window of settled steps.
  const failures = p.steps.filter((step) => step.state === "failed").length;
  const tasks =
    view.taskMode === "task"
      ? view.tasks.filter((task) => task.status !== "completed").map((task) => task.subject)
      : view.todos.filter((todo) => todo.status !== "completed").map((todo) => todo.content);
  const change = async (method: "session/pause" | "session/continue") => {
    try {
      await agent.call(view.workspaceId, method, { sessionId: view.id });
    } catch (error) {
      useUi.getState().toast(describeError(error), "danger");
    }
  };
  const label = paused ? t("继续任务") : t("暂停任务");
  const Icon = paused ? Play : Pause;
  const btn = "inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-fg-2 hover:bg-surface-2 hover:text-fg";
  return (
    <section data-turn-progress={p.state} aria-label={t("任务进度")} className="mx-3 border-b border-line py-1.5 text-[12px] text-fg-2">
      <div className="flex min-w-0 items-center gap-1">
        <button
          type="button"
          className="inline-flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1 text-left hover:bg-surface-2"
          aria-label={t("查看任务进度")}
          aria-expanded={open}
          onClick={toggle}
        >
          <ListChecks className="size-3.5 shrink-0 text-fg-3" />
          <span className="truncate" role="status">
            {current(p, view)}
          </span>
          {p.completed > 0 && <span className="shrink-0 text-fg-3 tabular-nums">{t("已完成 {count} 步", { count: p.completed })}</span>}
          {failures > 0 && <span className="shrink-0 text-danger tabular-nums">{t("近期失败 {count} 次", { count: failures })}</span>}
          <ChevronDown className={open ? "size-3 shrink-0 rotate-180" : "size-3 shrink-0"} />
        </button>
        {active && (
          <button className={btn} type="button" aria-label={label} onClick={() => void change(paused ? "session/continue" : "session/pause")}>
            <Icon className="size-3" />
            {paused ? t("继续") : t("暂停")}
          </button>
        )}
        {active && !view.busy && (
          <button className={btn} type="button" onClick={() => void cancelTask(view.id)}>
            <Square className="size-3" />
            {t("取消任务")}
          </button>
        )}
      </div>
      {open && (
        <div data-progress-detail="" className="scroll-thin max-h-[min(28vh,180px)] overflow-y-auto px-2 py-1.5 leading-5">
          {paused && <p>{t("已启动的操作可以收尾，继续前不会启动新工具。")}</p>}
          {stopped && <p>{t("后续操作已停止。已经生效的更改不会自动撤回。")}</p>}
          {p.background > 0 && <p>{t("后台运行 {count} 项", { count: p.background })}</p>}
          {tasks.length > 0 && <p className="text-fg-3">{t("未完成的任务")}</p>}
          {tasks.map((task, i) => (
            <p key={`${i}-${task}`} className="break-words font-medium">
              {task}
            </p>
          ))}
          {p.steps.length > 0 && <p className="mt-1 text-fg-3">{t("最近操作")}</p>}
          {p.steps
            .slice()
            .reverse()
            .map((step, i) => {
              const action = progressAction(view, step);
              return (
                <div key={`${step.id}-${i}`} className="flex items-baseline justify-between gap-2">
                  <span className="truncate" title={`${step.name} · ${action}`}>
                    {action}
                  </span>
                  <span className={step.state === "failed" || step.state === "denied" ? "shrink-0 text-danger" : "shrink-0 text-fg-3"}>
                    {waitingLabel(view, step.id) ?? stateLabel(step.state)}
                  </span>
                </div>
              );
            })}
          {!p.steps.length && !tasks.length && !p.background && <p className="text-fg-3">{t("还没有工具执行记录。")}</p>}
          {p.steps.some((step) => step.state === "denied" || step.state === "failed") && <p className="mt-1">{t("可在对话中展开对应操作，查看失败原因。")}</p>}
        </div>
      )}
    </section>
  );
}
