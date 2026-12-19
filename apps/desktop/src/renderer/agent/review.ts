/**
 * Review comments on diff lines, and the message that hands them to the
 * Agent. Pure; the comments themselves live in `state/review`.
 */

import { t } from "../../shared/i18n";
import type { DiffLine } from "./viewModel";

export interface ReviewComment {
  id: string;
  path: string;
  /** The commented line, with up to two lines around it from the same hunk. */
  snippet: DiffLine[];
  /** Where the commented line is in `snippet`. */
  at: number;
  text: string;
}

const CONTEXT = 2;

/** The line number a diff line shows: its new number, or the old one for a removed line. */
export const lineNumberOf = (line: DiffLine): number | undefined => (line.type === "del" ? line.oldNo : line.newNo);

/** The line at `index` of a diff and up to two lines either side of it, without crossing a hunk. */
export function snippetAt(diff: DiffLine[], index: number): { snippet: DiffLine[]; at: number } {
  let start = index;
  while (start > index - CONTEXT && start > 0 && diff[start - 1]!.type !== "hunk") start -= 1;
  let end = index;
  while (end < index + CONTEXT && end < diff.length - 1 && diff[end + 1]!.type !== "hunk") end += 1;
  return { snippet: diff.slice(start, end + 1), at: index - start };
}

/** The same line in another copy of the diff, e.g. after more edits were merged into it. */
export function sameLine(comment: ReviewComment, line: DiffLine): boolean {
  const target = comment.snippet[comment.at]!;
  return target.type === line.type && target.text === line.text && lineNumberOf(target) === lineNumberOf(line);
}

function where(comment: ReviewComment): string {
  const line = comment.snippet[comment.at]!;
  const path = `\`${comment.path}\``;
  const number = lineNumberOf(line);
  if (line.local || number === undefined) return t("{path} 中的一处修改", { path });
  return line.type === "del" ? t("{path} 第 {line} 行（改动前，已删除）", { path, line: number }) : t("{path} 第 {line} 行", { path, line: number });
}

function code(comment: ReviewComment): string {
  const numbered = !comment.snippet.some((line) => line.local);
  const width = Math.max(...comment.snippet.map((line) => String(lineNumberOf(line) ?? "").length));
  const text = comment.snippet
    .map((line, index) => {
      const mark = index === comment.at ? ">" : " ";
      const sign = line.type === "add" ? "+" : line.type === "del" ? "-" : " ";
      const number = numbered ? ` ${String(lineNumberOf(line) ?? "").padStart(width)} |` : "";
      return `${mark}${sign}${number} ${line.text}`;
    })
    .join("\n");
  const ticks = text.includes("```") ? "````" : "```";
  return `${ticks}\n${text}\n${ticks}`;
}

/** The message that hands review comments to the Agent: for each one the file, the line, the code around it, and the comment. */
export function reviewMessage(comments: ReviewComment[]): string {
  const head = t("请处理下面 {count} 条代码评审意见。代码片段里以 > 开头的是评论所在的行。", { count: comments.length });
  return [head, ...comments.map((c) => `${where(c)}\n${code(c)}\n${c.text.trim()}`)].join("\n\n");
}
