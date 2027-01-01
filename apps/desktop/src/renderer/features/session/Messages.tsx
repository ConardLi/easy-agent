import {
  ChevronRight,
  CircleAlert,
  CircleSlash,
  Cpu,
  Eraser,
  FileCode2,
  FileText,
  GitFork,
  Layers,
  Lightbulb,
  Repeat2,
  RotateCcw,
  SquareTerminal,
  ToggleRight,
} from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { memo, useState } from "react";
import type { SessionCheckpoint } from "../../../shared/agent";
import { t } from "../../../shared/i18n";
import type { Block, NoticeAction } from "../../agent/viewModel";
import { Button, cn, IconButton, Menu, MenuContent, MenuItem, MenuTrigger, Tooltip } from "../../design/primitives";
import { duration, shortTime } from "../../lib/format";
import { forkFrom, loadCheckpoints, regenerate, requestRewind, runCommand } from "../../state/actions";
import { useExpanded } from "../../state/expanded";
import { useSettings } from "../../state/settings";
import { CopyButton, Markdown } from "./Markdown";
import { ImagePreview } from "./Media";
import { modelErrorSummary } from "./modelError";

type Of<K extends Block["kind"]> = Extract<Block, { kind: K }>;

/** Why a control is unavailable while the Agent works. */
const busyReason = () => t("这一轮结束后再操作");

export function UserMessage({ block, sessionId, busy }: { block: Of<"user">; sessionId: string; busy: boolean }) {
  const [menu, setMenu] = useState(false);
  /** undefined while loading, null when this prompt cannot be gone back to. */
  const [checkpoint, setCheckpoint] = useState<SessionCheckpoint | null | undefined>(undefined);

  const openMenu = (open: boolean) => {
    setMenu(open);
    if (!open) return;
    setCheckpoint(undefined);
    if (block.messageIndex === undefined) return setCheckpoint(null);
    void loadCheckpoints(sessionId).then((list) => setCheckpoint(list?.find((c) => c.messageIndex === block.messageIndex) ?? null));
  };

  const unavailable = busy
    ? busyReason()
    : checkpoint === undefined
      ? t("正在读取检查点…")
      : checkpoint === null
        ? block.messageIndex === undefined
          ? t("上下文清空或压缩前的消息不能回退")
          : t("这条消息不能回退")
        : null;
  const ready = unavailable === null && checkpoint ? checkpoint : null;

  return (
    <div className="group/user flex flex-col items-end">
      {block.attachments && block.attachments.length > 0 && (
        <div className="mb-1.5 flex flex-wrap justify-end gap-1.5">
          {block.attachments.map((a) =>
            a.kind === "image" && a.dataUrl ? (
              <ImagePreview key={a.id} src={a.dataUrl} alt={a.name} thumbnail />
            ) : (
              <span key={a.id} className="flex h-8 items-center gap-1.5 rounded-lg border border-line bg-surface px-2.5 text-[12px] text-fg-2">
                <FileText className="size-3.5 text-fg-3" />
                {a.name}
              </span>
            ),
          )}
        </div>
      )}
      {block.text && (
        <div className="max-w-[82%] whitespace-pre-wrap rounded-[18px] rounded-br-[6px] bg-surface-2 px-4 py-2.5 text-[length:var(--chat-size)] leading-[1.62] text-fg">
          {block.text}
        </div>
      )}
      <div
        className={cn(
          "mt-1 flex h-7 items-center gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover/user:opacity-100",
          menu && "opacity-100",
        )}
      >
        {block.at !== undefined && <span className="tabular mr-1 text-[11px] text-fg-3">{shortTime(block.at)}</span>}
        {block.text && <CopyButton text={block.text} />}
        <Menu open={menu} onOpenChange={openMenu}>
          <Tooltip content={t("回退")}>
            <MenuTrigger asChild>
              <IconButton size="sm" aria-label={t("回退")} active={menu}>
                <RotateCcw />
              </IconButton>
            </MenuTrigger>
          </Tooltip>
          <MenuContent align="end" className="w-[264px]">
            <MenuItem icon={<GitFork />} className="h-auto items-start py-2" disabled={!ready} onSelect={() => ready && void forkFrom(sessionId, ready)}>
              <span className="block font-medium">{t("从这里分叉")}</span>
              <span className="block whitespace-normal text-[12px] text-fg-3">{unavailable ?? t("新开一个会话，从这条消息之前继续；代码不动")}</span>
            </MenuItem>
            <MenuItem
              icon={<FileCode2 />}
              className="h-auto items-start py-2"
              disabled={!ready?.files}
              onSelect={() => ready && requestRewind(sessionId, ready, "files")}
            >
              <span className="block font-medium">{t("只回退代码")}</span>
              <span className="block whitespace-normal text-[12px] text-fg-3">
                {unavailable ?? (ready?.files ? t("文件恢复到这条消息之前，对话保留") : t("这条消息之前没有文件检查点"))}
              </span>
            </MenuItem>
            <MenuItem
              icon={<RotateCcw />}
              className="h-auto items-start py-2"
              disabled={!ready}
              onSelect={() => ready && requestRewind(sessionId, ready, ready.files ? "both" : "conversation", "edit")}
            >
              <span className="block font-medium">{t("回退对话和代码")}</span>
              <span className="block whitespace-normal text-[12px] text-fg-3">
                {unavailable ?? (ready?.files ? t("两者都回到这条消息之前，消息放回输入框") : t("没有文件检查点，只回退对话，消息放回输入框"))}
              </span>
            </MenuItem>
          </MenuContent>
        </Menu>
      </div>
    </div>
  );
}

export function AssistantMessage({ block, last, sessionId, busy }: { block: Of<"assistant">; last: boolean; sessionId: string; busy: boolean }) {
  return (
    <div className="group/msg">
      <Markdown text={block.text} streaming={block.streaming} />
      {/* Reserve the action row while streaming so the last line stays put on commit. */}
      {last && block.text.length > 120 && (
        <div className="mt-1.5 flex h-7 items-center gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover/msg:opacity-100">
          {!block.streaming && (
            <>
              <CopyButton text={block.text} />
              <Tooltip content={busy ? t("重新生成：{reason}", { reason: busyReason() }) : t("重新生成")}>
                <span>
                  <IconButton size="sm" aria-label={t("重新生成")} disabled={busy} onClick={() => void regenerate(sessionId)}>
                    <Repeat2 />
                  </IconButton>
                </span>
              </Tooltip>
            </>
          )}
        </div>
      )}
    </div>
  );
}

export function ThinkingBlock({ block, showThinking = true }: { block: Of<"thinking">; showThinking?: boolean }) {
  const [open, setOpen] = useExpanded("thinking", false);
  if (block.redacted)
    return (
      <div className="flex min-h-7 items-center gap-2 text-[13px] text-fg-3">
        <Lightbulb className="size-[14px] shrink-0" />
        {t("模型未提供可展示的思考摘要")}
      </div>
    );
  const expanded = open || (block.streaming && showThinking);
  return (
    <div>
      <button
        type="button"
        aria-expanded={!!expanded}
        onClick={() => setOpen((v) => !v)}
        className="group/row -mx-2 flex h-7 items-center gap-2 rounded-lg px-2 text-[13px] transition-colors hover:bg-surface-2/70"
      >
        <Lightbulb className={cn("size-[14px]", block.streaming ? "text-accent" : "text-fg-3")} />
        {block.streaming ? (
          <span className="text-shimmer font-medium">{t("思考中")}</span>
        ) : (
          <span className="text-fg-2">{block.durationMs !== undefined ? t("思考了 {duration}", { duration: duration(block.durationMs) }) : t("思考过程")}</span>
        )}
        <ChevronRight className={cn("size-3.5 text-fg-4 transition-transform group-hover/row:text-fg-3", expanded && "rotate-90")} />
      </button>
      <AnimatePresence initial={false}>
        {expanded && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
            className="overflow-hidden"
          >
            <div className="ml-[7px] mt-1 border-l border-line pb-1 pl-4">
              <Markdown text={block.text} streaming={block.streaming} className="text-fg-2 [--chat-size:13.5px] [&_*]:!text-fg-2" />
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

const NOTICE_ICONS = {
  compact: Layers,
  mode: ToggleRight,
  interrupt: CircleSlash,
  clear: Eraser,
  command: SquareTerminal,
  error: CircleAlert,
  model: Cpu,
} as const;

function noticeActionLabel(action: NoticeAction): string {
  return { compact: t("压缩上下文"), clear: t("清空上下文"), models: t("去设置模型") }[action];
}

// A later streaming reply shouldn't parse an earlier provider response on each delta.
const ModelErrorNotice = memo(function ModelErrorNotice({ title, detail, retry }: { title: string; detail: string; retry?: boolean }) {
  const [open, setOpen] = useExpanded("error", false);
  const summary = retry ? undefined : modelErrorSummary(detail);
  return (
    <div className="rounded-xl border border-line bg-surface/60 px-3.5 py-2.5 text-[12.5px] leading-[1.6]">
      <div className="flex flex-wrap items-start gap-x-3 gap-y-1">
        <div role={retry ? undefined : "alert"} className="min-w-0 flex-[1_1_15rem]">
          <div className={cn("flex items-center gap-2 font-medium", retry ? "text-warning" : "text-danger")}>
            <CircleAlert className="size-3.5 shrink-0" />
            <span>{title}</span>
            {summary?.status && <span className="shrink-0 text-xs font-normal text-fg-3">HTTP {summary.status}</span>}
          </div>
          {summary?.message && <p className="mt-0.5 pl-[22px] text-fg-2 [overflow-wrap:anywhere]">{summary.message}</p>}
        </div>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="flex items-center gap-1 rounded text-xs leading-5 text-fg-3 hover:text-fg"
        >
          {t("错误详情")}
          <ChevronRight className={cn("size-3.5", open && "rotate-90")} />
        </button>
      </div>
      {open && (
        <div className="mt-2 flex items-start gap-2 border-t border-line pt-2">
          <pre className="scroll-thin max-h-40 min-w-0 flex-1 overflow-y-auto whitespace-pre-wrap font-mono text-xs text-fg-2 [overflow-wrap:anywhere]">
            {detail}
          </pre>
          <CopyButton text={detail} label={t("复制错误详情")} />
        </div>
      )}
    </div>
  );
});

export function NoticeBlock({ block, busy = false }: { block: Of<"notice">; busy?: boolean }) {
  const Icon = NOTICE_ICONS[block.icon];
  if (block.actions?.length) {
    // A notice that asks for something: the reason, the detail, and the commands that resolve it.
    return (
      <div
        role={block.tone === "danger" ? "alert" : "status"}
        className={cn(
          "flex items-center gap-3 rounded-xl border px-4 py-3",
          block.tone === "danger" ? "border-danger/30 bg-danger/8" : "border-warning/30 bg-warning/8",
        )}
      >
        <Icon className={cn("size-4 shrink-0", block.tone === "danger" ? "text-danger" : "text-warning")} />
        <div className="min-w-0 flex-1 text-[12.5px] leading-[1.55] text-fg-2">
          <span className="font-medium text-fg">{block.text}</span>
          {block.detail && <span className="block text-[12px] text-fg-3">{block.detail}</span>}
        </div>
        {block.actions.map((action, i) => (
          <Button
            key={action}
            size="sm"
            variant={i === 0 ? "outline" : "ghost"}
            disabled={busy && action !== "models"}
            title={busy && action !== "models" ? busyReason() : undefined}
            onClick={() => (action === "models" ? useSettings.getState().openSettings("models") : void runCommand(action))}
          >
            {noticeActionLabel(action)}
          </Button>
        ))}
      </div>
    );
  }
  if (block.icon === "error" && block.detail && (block.retry || /^API Error\b/.test(block.detail))) {
    return <ModelErrorNotice title={block.text} detail={block.detail} retry={block.retry} />;
  }
  if (block.detail && block.icon === "command") {
    return (
      <div className="overflow-hidden rounded-xl border border-line bg-surface">
        <div className="flex h-8 items-center gap-2 border-b border-line px-3 text-[12px] text-fg-2">
          <Icon className="size-3.5 text-fg-3" />
          <span className="font-mono">{block.text}</span>
        </div>
        <pre className="scroll-thin overflow-x-auto px-3.5 py-2.5 font-mono text-[12px] leading-[1.75] text-fg-2">
          {block.detail.split("\n").map((line, i) => (
            <div key={i} className={cn(line.startsWith("✓") && "[&>span]:text-success", line.startsWith("✗") && "text-danger")}>
              {line.startsWith("✓") ? (
                <>
                  <span>✓</span>
                  {line.slice(1)}
                </>
              ) : (
                line
              )}
            </div>
          ))}
        </pre>
      </div>
    );
  }
  return (
    <div className="flex items-center gap-3 py-0.5 text-[12px]">
      <span className="h-px flex-1 bg-line" />
      <span
        className={cn(
          "flex min-w-0 items-center gap-1.5",
          block.tone === "warning" && "text-warning",
          block.tone === "danger" && "text-danger",
          block.tone === "success" && "text-success",
          block.tone === "info" && "text-fg-3",
        )}
      >
        <Icon className="size-3.5 shrink-0" />
        <span className="min-w-0 [overflow-wrap:anywhere]">
          <span>{block.text}</span>
          {block.detail && <span className="text-fg-3"> · {block.detail}</span>}
        </span>
      </span>
      <span className="h-px flex-1 bg-line" />
    </div>
  );
}
