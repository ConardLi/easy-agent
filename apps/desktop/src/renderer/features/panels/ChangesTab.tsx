import { ChevronDown, ChevronRight, FileMinus2, FilePen, FilePlus2, MessageSquare, Send, Undo2, X } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { type KeyboardEvent, type ReactNode, useMemo, useState } from "react";
import { t } from "../../../shared/i18n";
import { type ChangeTurn, changesOf, changeTurnsOf } from "../../agent/projector/derive";
import type { SessionView } from "../../agent/projector/session";
import type { FileChange } from "../../agent/viewModel";
import { Button, cn, IconButton, Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger, Tooltip } from "../../design/primitives";
import { basename, dirname } from "../../lib/format";
import { requestFileRewind, requestRewind } from "../../state/actions";
import { type ReviewComment, sameLine, snippetAt } from "../../agent/review";
import { sendReview, useComments, useReview } from "../../state/review";
import { DiffStat, DiffView } from "../session/DiffView";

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

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

function CommentEditor({ onSave, onCancel }: { onSave: (text: string) => void; onCancel: () => void }) {
  const [text, setText] = useState("");
  const save = () => {
    if (text.trim()) onSave(text.trim());
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      save();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onCancel();
    }
  };
  return (
    <div className="rounded-lg border border-line-strong bg-canvas p-2 shadow-sm">
      <textarea
        // biome-ignore lint/a11y/noAutofocus: the editor opens because the user asked to comment on this line
        autoFocus
        aria-label={t("评论内容")}
        placeholder={t("想让 Agent 怎么改这一行？")}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={onKeyDown}
        rows={2}
        className="block w-full resize-none bg-transparent text-[12.5px] leading-[1.6] text-fg outline-none placeholder:text-fg-4"
      />
      <div className="mt-1.5 flex items-center justify-end gap-1.5">
        <Button size="sm" variant="ghost" onClick={onCancel}>
          {t("取消")}
        </Button>
        <Button size="sm" variant="primary" disabled={!text.trim()} onClick={save}>
          {t("添加评论")}
        </Button>
      </div>
    </div>
  );
}

function SavedComment({ comment, onRemove }: { comment: ReviewComment; onRemove: () => void }) {
  return (
    <div role="note" aria-label={t("评论")} className="flex items-start gap-2 rounded-lg border border-line bg-surface-2/70 px-2.5 py-1.5">
      <MessageSquare className="mt-[3px] size-3.5 shrink-0 text-accent" />
      <span className="min-w-0 flex-1 whitespace-pre-wrap text-[12.5px] leading-[1.6] text-fg">{comment.text}</span>
      <IconButton size="sm" aria-label={t("删除评论")} onClick={onRemove}>
        <X />
      </IconButton>
    </div>
  );
}

function ChangeRow({
  change,
  sessionId,
  busy,
  turn,
}: {
  change: FileChange;
  sessionId: string;
  busy: boolean;
  /** The turn the panel shows; null for every change of the session. */
  turn: ChangeTurn | null;
}) {
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<number | null>(null);
  const all = useComments(sessionId);
  const comments = useMemo(() => all.filter((c) => c.path === change.path), [all, change.path]);
  // Each comment shows under the first line that matches it.
  const placed = useMemo(() => {
    const at = new Map<number, ReviewComment[]>();
    for (const comment of comments) {
      const index = change.diff.findIndex((line) => line.type !== "hunk" && sameLine(comment, line));
      if (index >= 0) at.set(index, [...(at.get(index) ?? []), comment]);
    }
    return at;
  }, [comments, change.diff]);
  const Icon = change.kind === "added" ? FilePlus2 : change.kind === "deleted" ? FileMinus2 : FilePen;
  const archivedTurn = turn !== null && turn.messageIndex === undefined;
  const revertHint = busy
    ? t("这一轮结束后再回退")
    : archivedTurn
      ? t("上下文清空或压缩后，这一轮之前的文件状态不能单独恢复")
      : turn
        ? t("把这个文件恢复到这一轮开始之前")
        : t("把这个文件恢复到这个会话改它之前");

  const below = (index: number) => {
    const here = placed.get(index) ?? [];
    if (here.length === 0 && editing !== index) return null;
    return (
      <div className="flex flex-col gap-1.5">
        {here.map((comment) => (
          <SavedComment key={comment.id} comment={comment} onRemove={() => useReview.getState().remove(sessionId, comment.id)} />
        ))}
        {editing === index && (
          <CommentEditor
            onCancel={() => setEditing(null)}
            onSave={(text) => {
              useReview.getState().add(sessionId, { path: change.path, ...snippetAt(change.diff, index), text });
              setEditing(null);
            }}
          />
        )}
      </div>
    );
  };

  return (
    <div className="group/file border-b border-line last:border-b-0">
      <div className="flex h-10 items-center gap-1 pr-2 hover:bg-surface-2/50">
        <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className="flex h-full min-w-0 flex-1 items-center gap-2 pl-3 text-left">
          <ChevronRight className={cn("size-3.5 shrink-0 text-fg-4 transition-transform", open && "rotate-90")} />
          <Icon className={cn("size-3.5 shrink-0", change.kind === "added" ? "text-success" : change.kind === "deleted" ? "text-danger" : "text-fg-3")} />
          <span className="min-w-0 flex-1 truncate">
            <span className="font-mono text-[12.5px] text-fg">{basename(change.path)}</span>
            <span className="ml-1.5 font-mono text-[11px] text-fg-3">{dirname(change.path)}</span>
          </span>
          {comments.length > 0 && (
            <span className="tabular flex items-center gap-1 text-[11px] text-accent">
              <MessageSquare className="size-3" />
              <span className="sr-only">{t("{count} 条评论", { count: comments.length })}</span>
              <span aria-hidden>{comments.length}</span>
            </span>
          )}
          <DiffStat added={change.added} removed={change.removed} />
        </button>
        <Tooltip content={revertHint}>
          <span>
            <IconButton
              size="sm"
              aria-label={t("回退这个文件")}
              disabled={busy || archivedTurn}
              onClick={() => void requestFileRewind(sessionId, change.path, turn ? (turn.messageIndex ?? null) : null)}
              className="opacity-0 focus-visible:opacity-100 group-hover/file:opacity-100"
            >
              <Undo2 />
            </IconButton>
          </span>
        </Tooltip>
      </div>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div initial={{ height: 0 }} animate={{ height: "auto" }} exit={{ height: 0 }} transition={{ duration: 0.2 }} className="overflow-hidden">
            <div className="border-t border-line bg-surface">
              <DiffView lines={change.diff} collapseAfter={18} className="py-1 text-[11.5px]" onComment={setEditing} below={below} />
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

function TurnPicker({
  turns,
  value,
  onChange,
  total,
}: {
  turns: ChangeTurn[];
  value: ChangeTurn | null;
  onChange: (id: string | null) => void;
  total: number;
}) {
  return (
    <Menu>
      <MenuTrigger asChild>
        <button
          type="button"
          className="no-drag flex h-7 min-w-0 items-center gap-1 rounded-lg px-2 text-[12.5px] font-medium text-fg-2 transition-colors hover:bg-surface-2 hover:text-fg data-[state=open]:bg-surface-2"
        >
          <span className="truncate">{value ? t("第 {number} 轮", { number: value.number }) : t("全部轮次")}</span>
          <ChevronDown className="size-3.5 shrink-0 text-fg-3" />
        </button>
      </MenuTrigger>
      <MenuContent className="max-w-[320px]">
        <MenuItem selected={value === null} hint={t("{count} 个文件", { count: total })} onSelect={() => onChange(null)}>
          {t("全部轮次")}
        </MenuItem>
        <MenuSeparator />
        {turns.map((turn) => (
          <MenuItem key={turn.id} selected={value?.id === turn.id} hint={t("{count} 个文件", { count: turn.files })} onSelect={() => onChange(turn.id)}>
            {t("第 {number} 轮", { number: turn.number })}
            <span className="ml-1.5 text-fg-3">{oneLine(turn.prompt)}</span>
          </MenuItem>
        ))}
      </MenuContent>
    </Menu>
  );
}

function ReviewBar({ sessionId, comments }: { sessionId: string; comments: ReviewComment[] }) {
  return (
    <section
      aria-label={t("待发送的评论")}
      className="sticky bottom-0 mt-3 flex items-center gap-2 rounded-xl border border-line bg-elevated px-3 py-2 shadow-pop"
    >
      <MessageSquare className="size-3.5 shrink-0 text-accent" />
      <span className="min-w-0 flex-1 truncate text-[12.5px] text-fg-2">
        {emphasize(t("{count} 条评论待发送", { count: comments.length }), String(comments.length), "font-medium text-fg")}
      </span>
      <Button size="sm" variant="ghost" onClick={() => useReview.getState().clear(sessionId)}>
        {t("清空")}
      </Button>
      <Button size="sm" variant="primary" onClick={() => void sendReview(sessionId)}>
        <Send />
        {t("发给 Agent")}
      </Button>
    </section>
  );
}

function Empty({ title, hint }: { title: string; hint: string }) {
  return (
    <div className="flex flex-col items-center justify-center px-8 py-16 text-center">
      <span className="mb-3 flex size-10 items-center justify-center rounded-xl border border-line bg-surface text-fg-3 [&_svg]:size-[18px]">
        <FilePen />
      </span>
      <div className="text-[13px] font-medium text-fg-2">{title}</div>
      <div className="mt-1 text-[12px] leading-[1.6] text-fg-3">{hint}</div>
    </div>
  );
}

/** The files the session changed, every turn together or one turn at a time, with comments to send back. */
export function ChangesTab({ view }: { view: SessionView }) {
  const [picked, setPicked] = useState<string | null>(null);
  const turns = useMemo(() => changeTurnsOf(view), [view]);
  const all = useMemo(() => changesOf(view), [view]);
  // A turn whose changes were all undone falls back to every turn.
  const turn = turns.find((item) => item.id === picked) ?? null;
  const changes = useMemo(() => (turn ? changesOf(view, turn.id) : all), [view, turn, all]);
  const comments = useComments(view.id);

  if (all.length === 0) {
    return (
      <div className="p-3">
        <Empty title={t("还没有文件改动")} hint={t("Agent 编辑或创建文件后，改动会汇总在这里。命令行里改的文件不会出现在这里。")} />
        {comments.length > 0 && <ReviewBar sessionId={view.id} comments={comments} />}
      </div>
    );
  }
  const added = changes.reduce((n, c) => n + c.added, 0);
  const removed = changes.reduce((n, c) => n + c.removed, 0);
  return (
    <div className="flex min-h-full flex-col p-3">
      <div className="mb-2.5 flex items-center gap-2 pl-0.5">
        <TurnPicker turns={turns} value={turn} onChange={setPicked} total={all.length} />
        <div className="min-w-0 flex-1 truncate text-[12.5px] text-fg-2">
          {emphasize(t("{count} 个文件", { count: changes.length }), String(changes.length), "font-medium text-fg")}
          <DiffStat added={added} removed={removed} className="ml-2" />
        </div>
        {!turn && (
          <Tooltip content={view.busy ? t("这一轮结束后再回退") : t("撤销本会话的全部文件改动")}>
            <span>
              <IconButton size="sm" aria-label={t("全部回退")} disabled={view.busy} onClick={() => requestRewind(view.id, null, "files")}>
                <Undo2 />
              </IconButton>
            </span>
          </Tooltip>
        )}
      </div>
      {turn && (
        <p className="mb-2.5 truncate px-0.5 text-[12px] text-fg-3" title={turn.prompt}>
          {t("这一轮的消息：{prompt}", { prompt: oneLine(turn.prompt) })}
        </p>
      )}
      <div className="overflow-hidden rounded-xl border border-line bg-canvas">
        {changes.map((c) => (
          <ChangeRow key={c.path} change={c} sessionId={view.id} busy={view.busy} turn={turn} />
        ))}
      </div>
      <p className="mt-2 px-0.5 text-[11.5px] leading-[1.6] text-fg-4">{t("展开文件后，把鼠标移到某一行左侧可以评论它。")}</p>
      {comments.length > 0 && <ReviewBar sessionId={view.id} comments={comments} />}
    </div>
  );
}
