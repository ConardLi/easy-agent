import { ChevronsUpDown, Plus } from "lucide-react";
import { Fragment, type ReactNode, useState } from "react";
import { t } from "../../../shared/i18n";
import type { DiffLine } from "../../agent/viewModel";
import { cn } from "../../design/primitives";

export function DiffStat({ added, removed, className }: { added?: number; removed?: number; className?: string }) {
  return (
    <span className={cn("tabular inline-flex items-center gap-1.5 font-mono text-[11.5px] font-medium", className)}>
      {added ? <span className="text-success">+{added}</span> : null}
      {removed ? <span className="text-danger">−{removed}</span> : null}
    </span>
  );
}

/**
 * A diff as a table. `onComment` adds a button to each numbered line to
 * comment on it; `below` renders a full-width row after a line, for its
 * comments or the comment being written.
 */
export function DiffView({
  lines,
  collapseAfter = 14,
  className,
  onComment,
  below,
}: {
  lines: DiffLine[];
  collapseAfter?: number;
  className?: string;
  onComment?: (index: number) => void;
  below?: (index: number) => ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const collapsible = lines.length > collapseAfter + 4;
  const shown = collapsible && !expanded ? lines.slice(0, collapseAfter) : lines;
  const columns = onComment ? 4 : 3;

  return (
    <div className={cn("relative font-mono text-[12px] leading-[1.7]", className)}>
      <div className={cn("scroll-thin overflow-x-auto", below && "@container")}>
        <table className="w-full border-collapse">
          <tbody>
            {shown.map((line, i) => {
              const extra = below?.(i);
              const number = line.type === "add" ? line.newNo : line.oldNo;
              const row =
                line.type === "hunk" ? (
                  <tr key={`h${i}`} className="bg-accent-softer text-fg-3">
                    <td colSpan={columns} className="select-none px-3 py-0.5 text-[11px]">
                      {line.text}
                    </td>
                  </tr>
                ) : (
                  <tr key={`l${i}`} className={cn("group/line", line.type === "add" && "bg-[var(--diff-add)]", line.type === "del" && "bg-[var(--diff-del)]")}>
                    {onComment && (
                      <td className="w-[1%] select-none pl-1.5 align-top">
                        {number !== undefined && (
                          <button
                            type="button"
                            aria-label={t("评论第 {line} 行", { line: number })}
                            onClick={() => onComment(i)}
                            className="mt-[3px] flex size-4 items-center justify-center rounded bg-accent text-accent-fg opacity-0 transition-opacity focus-visible:opacity-100 group-hover/line:opacity-100"
                          >
                            <Plus className="size-3" />
                          </button>
                        )}
                      </td>
                    )}
                    <td className={cn("w-[1%] select-none whitespace-nowrap pr-2 text-right text-[11px] text-fg-4 tabular", onComment ? "pl-1.5" : "pl-3")}>
                      {number}
                    </td>
                    <td
                      className={cn(
                        "w-[1%] select-none pr-2 text-center",
                        line.type === "add" ? "text-success" : line.type === "del" ? "text-danger" : "text-transparent",
                      )}
                    >
                      {line.type === "add" ? "+" : line.type === "del" ? "−" : " "}
                    </td>
                    <td className={cn("whitespace-pre pr-4", line.type === "ctx" ? "text-fg-2" : "text-fg")}>{line.text || " "}</td>
                  </tr>
                );
              return extra ? (
                <Fragment key={`g${i}`}>
                  {row}
                  <tr>
                    <td colSpan={columns} className="py-1.5 font-sans">
                      {/* Long code lines scroll sideways; comments stay in view at the panel's width. */}
                      <div className="sticky left-0 w-[100cqw] px-3">{extra}</div>
                    </td>
                  </tr>
                </Fragment>
              ) : (
                row
              );
            })}
          </tbody>
        </table>
      </div>
      {collapsible && (
        <div className={cn(!expanded && "absolute inset-x-0 bottom-0 bg-gradient-to-t from-surface via-surface/90 to-transparent pt-10")}>
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
            className="flex h-8 w-full items-center justify-center gap-1.5 border-t border-line font-sans text-[12px] font-medium text-fg-3 transition-colors hover:text-fg"
          >
            <ChevronsUpDown className="size-3.5" />
            {expanded ? t("收起") : t("展开剩余 {count} 行", { count: lines.length - collapseAfter })}
          </button>
        </div>
      )}
    </div>
  );
}
