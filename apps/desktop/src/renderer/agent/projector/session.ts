/**
 * Folds the event stream of one session into what the conversation shows.
 * Pure: `applyEvent` returns a new view and never mutates its input, so the
 * same function serves live events, recorded fixtures, and tests.
 *
 * The committed conversation comes from `messages_changed`; the part of the
 * current reply that is still streaming comes from the deltas and tool
 * events, and is dropped once the reply is committed. Notices that are not
 * part of the conversation (mode switches, retries, errors) are pinned to the
 * number of messages that existed when they happened.
 */

import type {
  BackgroundAgentInfo,
  InteractionRequest,
  MessageParam,
  SessionEvent,
  SessionHistory,
  SessionState,
  SessionUsage,
  Task,
  TodoItem,
} from "../../../shared/agent";
import { getLocale, type LaterText, type Locale, shown, t, tLater, type Wording } from "../../../shared/i18n";
import { partialInput } from "../../lib/partialJson";
import { toolCall } from "../tools";
import type { Block, Effort, NoticeAction, NoticeIcon, PermissionMode, SessionStatus } from "../viewModel";
import { CARDLESS_TOOLS, compactSummary, projectMessages, resultText, type ToolLive, thinkingKey } from "./messages";

type Notice = Extract<Block, { kind: "notice" }>;
type NoticeTone = Notice["tone"];

/** A notice as a view keeps it: its text is worded when the conversation is shown, in the language of that moment. */
type StoredNotice = Omit<Notice, "text" | "detail"> & { text: Wording; detail?: Wording };

export interface StreamState {
  text: string;
  thinking: string | null;
  thinkingStartedAt?: number;
  thinkingDone?: boolean;
  /** Tool calls started in the reply that is still streaming. */
  tools: string[];
}

/** A block outside the committed conversation, shown after message `anchor - 1`. */
export interface Extra {
  anchor: number;
  block: Exclude<Block, Notice> | StoredNotice;
}

/**
 * Part of the conversation from before it was cleared or compacted: still
 * shown, no longer sent to the model. It is kept as the conversation rather
 * than as blocks, so it is worded in the language it is shown in.
 */
export interface ArchivedPart {
  messages: MessageParam[];
  extras: Extra[];
  tools: Record<string, ToolLive>;
  thinkingMs: Record<string, number>;
  cwd: string;
  toolDisplay?: SessionState["toolDisplay"];
}

export interface SessionView {
  toolDisplay?: SessionState["toolDisplay"];
  id: string;
  workspaceId: string;
  seq: number;
  cwd: string;
  busy: boolean;
  progress?: SessionState["progress"];
  model: string;
  permissionMode: PermissionMode;
  autoReview?: SessionState["autoReview"];
  permissionGrants?: SessionState["permissionGrants"];
  permissionScope?: SessionState["permissionScope"];
  effort: Effort;
  usage: SessionUsage | null;
  messages: MessageParam[];
  /** The conversation from before the context was cleared or compacted, oldest first. */
  archived: ArchivedPart[];
  extras: Extra[];
  stream: StreamState;
  tools: Record<string, ToolLive>;
  thinkingMs: Record<string, number>;
  /** The running turn's input and whether it runs the model. */
  turn: { input: string; runsModel: boolean } | null;
  /** A live retry can arrive after a reconnect without a matching turn_started. */
  retrying?: LaterText;
  pendingRequests: InteractionRequest[];
  todos: TodoItem[];
  tasks: Task[];
  taskMode: SessionState["taskMode"];
  backgroundAgents: BackgroundAgentInfo[];
  /** Write and Edit calls whose changes a files rewind undid; the Changes panel leaves them out. */
  reverted: string[];
  /** Increments for every notice, so notice ids stay unique. */
  counter: number;
}

const EMPTY_STREAM: StreamState = { text: "", thinking: null, tools: [] };

function modeLabel(mode: PermissionMode): LaterText {
  return { default: tLater("询问"), plan: tLater("计划"), auto: tLater("自动"), yolo: tLater("免询问") }[mode];
}

/** Commands the composer's pickers run; their text output is replaced by a notice of the change. */
const QUIET_COMMANDS = /^\/(mode|model|effort|think)\b/;

export function effortOf(state: Pick<SessionState, "thinking" | "effort">): Effort {
  if (state.thinking?.type === "disabled") return "off";
  return state.effort ?? "default";
}

/** Pending requests show as cards at the end of the conversation, once each. */
function withRequestBlocks(view: SessionView): SessionView {
  const present = new Set(view.extras.map((e) => e.block.id));
  const missing = view.pendingRequests.filter((r) => !present.has(r.id));
  if (missing.length === 0) return view;
  const blocks = missing.map((request): Extra => ({ anchor: view.messages.length, block: { kind: "request", id: request.id, request } }));
  return { ...view, extras: [...view.extras, ...blocks] };
}

/** A restarted process cannot resolve old requests. Keep their history without leaving actionable cards. */
function closeMissingRequests(extras: Extra[], pending: InteractionRequest[]): Extra[] {
  const open = new Set(pending.map((request) => request.id));
  return extras.map((extra) => {
    const { block } = extra;
    if (block.kind !== "request" || block.resolution || open.has(block.id)) return extra;
    return { ...extra, block: { ...block, resolution: "closed" } };
  });
}

export function viewFromState(workspaceId: string, state: SessionState, seq: number, previous?: SessionView): SessionView {
  return withRequestBlocks({
    toolDisplay: state.toolDisplay,
    id: state.sessionId,
    workspaceId,
    seq,
    cwd: state.cwd,
    busy: state.busy,
    progress: state.progress,
    model: state.model,
    permissionMode: state.permissionMode,
    autoReview: state.autoReview,
    permissionGrants: state.permissionGrants,
    permissionScope: state.permissionScope,
    effort: effortOf(state),
    usage: state.usage ?? null,
    messages: state.messages,
    archived: previous?.archived ?? [],
    extras: previous && previous.messages.length <= state.messages.length ? closeMissingRequests(previous.extras, state.pendingRequests) : [],
    stream: EMPTY_STREAM,
    tools: previous?.tools ?? {},
    thinkingMs: previous?.thinkingMs ?? {},
    turn: null,
    pendingRequests: state.pendingRequests,
    todos: state.todos ?? [],
    tasks: state.tasks ?? [],
    taskMode: state.taskMode,
    backgroundAgents: state.backgroundAgents ?? [],
    // The Agent reports the calls of the current conversation; archived ones are only known here.
    reverted: [...new Set([...(previous?.reverted ?? []), ...(state.revertedToolUses ?? [])])],
    counter: previous?.counter ?? 0,
  });
}

export function statusOf(view: SessionView): SessionStatus {
  if (view.pendingRequests.length > 0) return "waiting";
  return view.busy ? "running" : "idle";
}

function notice(
  view: SessionView,
  tone: NoticeTone,
  icon: NoticeIcon,
  text: Wording,
  detail?: Wording,
  { actions, retry }: { actions?: NoticeAction[]; retry?: boolean } = {},
): SessionView {
  const counter = view.counter + 1;
  const block: StoredNotice = {
    kind: "notice",
    id: `n${counter}`,
    tone,
    icon,
    text,
    ...(detail ? { detail } : {}),
    ...(actions ? { actions } : {}),
    ...(retry ? { retry } : {}),
  };
  return { ...view, counter, extras: [...view.extras, { anchor: view.messages.length, block }] };
}

const contextFull = () => tLater("上下文已满，这一轮停下了。压缩或清空上下文后再继续");

/**
 * A turn that could not choose a model, worded for this app: the Agent's own
 * message names `--model`, which only a terminal has.
 */
function modelFailure(error: { reason?: string; message: string }): { text: LaterText; detail: LaterText } | null {
  switch (error.reason) {
    case "model_selection_required":
      return {
        text: tLater("有多个模型，但还没有选定默认模型，这条消息没有发出去"),
        detail: tLater("在模型设置里选一个默认模型，或用输入框下方的模型选择器给这个会话选一个。"),
      };
    case "model_not_configured":
      return { text: tLater("还没有可用的模型，这条消息没有发出去"), detail: tLater("在模型设置里添加模型和 API Key 后再发送。") };
    case "profile_not_found":
      return {
        text: tLater("这个会话选用的模型已经不存在，这条消息没有发出去"),
        detail: tLater("换一个模型，或在模型设置里重新选择默认模型。"),
      };
    default:
      return null;
  }
}
const CONTEXT_LIMIT = /^Context window limit reached \((\d+) tokens estimated, blocking limit (\d+), window (\d+)\)/;

// First response or an end to the request clears the live status, including a
// retry that delivered some output before another attempt was needed.
const RETRY_END = new Set<SessionEvent["type"]>([
  "text_delta",
  "thinking_started",
  "thinking_delta",
  "tool_started",
  "messages_changed",
  "error",
  "turn_started",
  "turn_failed",
  "turn_completed",
]);

/** Only the active turn can say "retrying". The transcript keeps a factual
 * record even if the next response fails or the user cancels during backoff. */
function retryText(message: string, attempt: number, max: number) {
  const vars = { attempt, max };
  if (/\b429\b|rate limit/i.test(message))
    return { status: tLater("请求被限流，正在重试（第 {attempt}/{max} 次）", vars), record: tLater("限流重试（第 {attempt}/{max} 次）", vars) };
  if (/\b529\b|overload/i.test(message))
    return { status: tLater("服务繁忙，正在重试（第 {attempt}/{max} 次）", vars), record: tLater("服务繁忙重试（第 {attempt}/{max} 次）", vars) };
  return { status: tLater("请求失败，正在重试（第 {attempt}/{max} 次）", vars), record: tLater("请求失败重试（第 {attempt}/{max} 次）", vars) };
}

const hasActions = (block: Extra["block"] | undefined) => block?.kind === "notice" && !!block.actions?.length;

function lastNotice(view: SessionView): StoredNotice | undefined {
  const last = view.extras[view.extras.length - 1];
  return last?.block.kind === "notice" && last.anchor === view.messages.length ? last.block : undefined;
}

type ModelLabels = ReadonlyMap<string, string>;

/** Resolve names when rendering so a settings edit follows the same path as
 * a locale change. The notice in session state keeps the stable profile ID. */
function worded(block: Extra["block"], labels?: ModelLabels): Block {
  if (block.kind !== "notice") return block;
  const { text, detail, ...rest } = block;
  let wording = text;
  if (block.icon === "model" && typeof text !== "string" && typeof text.vars?.model === "string") {
    const model = labels?.get(text.vars.model);
    if (model) wording = { ...text, vars: { ...text.vars, model } };
  }
  return { ...rest, text: shown(wording), ...(detail !== undefined ? { detail: shown(detail) } : {}) };
}

/** Blocks of a conversation with the extras pinned between them; `busy` while its turn runs. */
function committedBlocks(part: ArchivedPart, busy: boolean, labels?: ModelLabels): Block[] {
  const projected = projectMessages(part.messages, {
    tools: part.tools,
    busy,
    cwd: part.cwd,
    thinkingMs: part.thinkingMs,
    toolDisplay: part.toolDisplay,
  });
  const out: Block[] = [];
  let next = 0;
  const extras = [...part.extras].sort((a, b) => a.anchor - b.anchor);
  // The live event knows the trigger. A restored transcript may only have the marker.
  const hasCompactEvent = extras.some(({ block }) => block.kind === "notice" && block.icon === "compact");
  // A question or plan the user answered failed on purpose (declined, rejected); its request card says so.
  const answered = new Set(extras.flatMap(({ block }) => (block.kind === "request" && "toolUseId" in block.request ? [block.request.toolUseId] : [])));
  for (const { at, block } of projected) {
    if (hasCompactEvent && block.kind === "notice" && block.icon === "compact") continue;
    if (block.kind === "tool" && CARDLESS_TOOLS.has(block.tool.name) && answered.has(block.id)) continue;
    while (next < extras.length && extras[next]!.anchor <= at) out.push(worded(extras[next++]!.block, labels));
    out.push(block);
  }
  while (next < extras.length) out.push(worded(extras[next++]!.block, labels));
  return out;
}

/** Older turns are display-only. Preserve the live message indices, stream and pending requests. */
export function withHistory(view: SessionView, history: SessionHistory): SessionView {
  if (!history.segments.length || view.archived.length) return view;
  const archived = history.segments.map(
    (messages): ArchivedPart => ({
      messages,
      extras: [],
      tools: {},
      thinkingMs: {},
      cwd: view.cwd,
      toolDisplay: view.toolDisplay,
    }),
  );
  return { ...view, archived, reverted: [...new Set([...view.reverted, ...history.revertedToolUses])] };
}

function archive(view: SessionView, retained = 0): ArchivedPart {
  const { messages, tools, thinkingMs, cwd, toolDisplay } = view;
  // Outstanding requests move with the active conversation, so they can still resolve.
  const extras = view.extras.filter(({ block }) => block.kind !== "request" || block.resolution);
  return { messages: retained ? messages.slice(0, -retained) : messages, extras, tools, thinkingMs, cwd, ...(toolDisplay ? { toolDisplay } : {}) };
}

/** Parts never change once archived, but their language and model labels can change. */
const archivedCache = new WeakMap<ArchivedPart, { index: number; locale: Locale; labels?: ModelLabels; blocks: Block[] }>();

/** The blocks of an archived part; its prompts can no longer be rewound to. */
function archivedBlocks(part: ArchivedPart, index: number, labels?: ModelLabels): Block[] {
  const cached = archivedCache.get(part);
  if (cached?.index === index && cached.locale === getLocale() && cached.labels === labels) return cached.blocks;
  const blocks = committedBlocks(part, false, labels).map((block) => {
    // Message indices restart at zero in each segment. Keep tool IDs for file history.
    if (block.kind === "tool" || block.kind === "request") return block;
    const id = `history-${index}-${block.id}`;
    if (block.kind !== "user") return { ...block, id };
    const { messageIndex: _, ...rest } = block;
    return { ...rest, id };
  });
  archivedCache.set(part, { index, locale: getLocale(), labels, blocks });
  return blocks;
}

/** Tool calls in the conversation that changed files, from message `from` on. */
function editsSince(view: SessionView, from: number): string[] {
  return projectMessages(view.messages, { tools: view.tools, busy: false })
    .filter(({ at, block }) => at >= from && block.kind === "tool" && (block.tool.name === "Write" || block.tool.name === "Edit"))
    .map(({ block }) => block.id);
}

function rewound(view: SessionView, event: Extract<SessionEvent, { type: "session_rewound" }>): SessionView {
  let next = view;
  if (event.scope !== "files") {
    // Notices and request cards of the removed turns go with them.
    next = { ...next, messages: event.messages, extras: next.extras.filter((e) => e.anchor <= event.messages.length), stream: EMPTY_STREAM };
  }
  if (event.scope === "conversation") return next;
  if (event.paths) {
    // One file went back: only its edits leave the Changes panel, also those from before a clear or compaction.
    const paths = new Set(event.paths);
    const earlier =
      event.messageIndex === null
        ? next.archived
            .flatMap((part, index) => archivedBlocks(part, index))
            .filter((b) => b.kind === "tool" && paths.has(b.tool.target))
            .map((b) => b.id)
        : [];
    next = { ...next, reverted: [...new Set([...next.reverted, ...event.revertedToolUses, ...earlier])] };
    const [file] = event.paths;
    return notice(
      next,
      "info",
      "clear",
      event.files.length === 0
        ? tLater("{file} 不用恢复，内容没有变化", { file: file ?? "" })
        : event.messageIndex === null
          ? tLater("已把 {file} 恢复到这个会话改它之前", { file: file ?? "" })
          : tLater("已把 {file} 恢复到这一轮之前", { file: file ?? "" }),
      event.files.length > 0 ? tLater("其他文件和对话保持不变，Agent 会知道这个文件被回退了") : undefined,
    );
  }
  const undone =
    event.messageIndex === null
      ? [
          ...next.archived
            .flatMap((part, index) => archivedBlocks(part, index))
            .filter((b) => b.kind === "tool")
            .map((b) => b.id),
          ...editsSince(view, 0),
        ]
      : editsSince(view, event.messageIndex);
  next = { ...next, reverted: [...new Set([...next.reverted, ...undone])] };
  if (event.scope === "both") return next;
  const count = event.files.length;
  if (event.messageIndex === null) {
    return notice(next, "info", "clear", count ? tLater("已回退本会话的全部文件改动，恢复了 {count} 个文件", { count }) : tLater("没有需要回退的文件改动"));
  }
  return notice(
    next,
    "info",
    "clear",
    count ? tLater("已把 {count} 个文件恢复到这条消息之前", { count }) : tLater("这条消息之后没有文件改动"),
    count ? tLater("对话保留不变，Agent 会知道文件被回退了") : undefined,
  );
}

/** Prefer a specific pending decision to the general "checking" phase. */
export function waitingLabel(view: SessionView, id: string): string | undefined {
  const request = view.pendingRequests.find((r) => "toolUseId" in r && r.toolUseId === id);
  if (request) return request.kind === "question" ? t("等待你的回答") : t("等待批准");
  const step = view.progress?.steps.find((s) => s.id === id);
  if (step?.state === "checking" || step?.state === "queued") {
    if (view.progress?.state === "paused") return t("已暂停");
    return step.state === "checking" ? t("正在检查权限") : t("尚未执行");
  }
}

/** Everything the conversation shows, top to bottom. */
export function blocksOf(view: SessionView, labels?: ModelLabels): Block[] {
  const blocks = [...view.archived.flatMap((part, index) => archivedBlocks(part, index, labels)), ...committedBlocks(view, view.busy, labels)];
  const present = new Set<string>();
  let hasRedaction = false;
  for (const block of blocks) {
    present.add(block.id);
    if (block.kind === "thinking" && block.redacted) hasRedaction = true;
  }
  const { stream } = view;
  if (stream.thinking !== null && stream.thinking.length > 0) {
    blocks.push({
      kind: "thinking",
      id: "live-thinking",
      text: stream.thinking,
      streaming: !stream.thinkingDone,
      ...(stream.thinkingDone ? { durationMs: view.thinkingMs[thinkingKey(stream.thinking)] ?? 0 } : {}),
    });
  }
  if (stream.text) blocks.push({ kind: "assistant", id: "live-text", text: stream.text, streaming: view.busy });
  for (const id of stream.tools) {
    const live = view.tools[id];
    if (!live || present.has(id) || CARDLESS_TOOLS.has(live.name)) continue;
    const input = live.input ?? partialInput(live.inputJson);
    blocks.push({
      kind: "tool",
      id,
      tool: toolCall({
        id,
        name: live.name,
        render: live.render ?? view.toolDisplay?.[live.name],
        running: view.busy,
        cwd: view.cwd,
        ...(input ? { input } : {}),
        ...(live.result ? { result: live.result } : {}),
        ...(live.startedAt ? { startedAt: live.startedAt } : {}),
        ...(live.completedAt ? { completedAt: live.completedAt } : {}),
        ...(live.liveOutput ? { liveOutput: live.liveOutput } : {}),
        ...(live.subagent ? { subagent: live.subagent } : {}),
      }),
    });
  }
  if (view.busy) {
    for (const [index, block] of blocks.entries()) {
      if (block.kind !== "tool" || block.tool.status !== "running") continue;
      const label = waitingLabel(view, block.id);
      if (label) blocks[index] = { ...block, tool: { ...block.tool, waitingLabel: label } };
    }
  }
  if (!hasRedaction) return blocks;
  // One explanation per user turn, even when the turn spans several
  // compactions. Prefer any readable summary the provider did return.
  const hints = new Set<Block>();
  let first: Block | undefined;
  let readable = false;
  for (const block of blocks) {
    if (block.kind === "user") {
      first = undefined;
      readable = false;
    } else if (block.kind === "thinking") {
      if (!block.redacted) {
        readable = true;
        if (first) hints.delete(first);
      } else if (!first && !readable) {
        first = block;
        hints.add(block);
      }
    }
  }
  return blocks.filter((block) => block.kind !== "thinking" || !block.redacted || hints.has(block));
}

function patchTool(view: SessionView, id: string, patch: Partial<ToolLive> & { name?: string }): SessionView {
  const current = view.tools[id] ?? { name: patch.name ?? "" };
  return { ...view, tools: { ...view.tools, [id]: { ...current, ...patch } } };
}

/** Text left in the stream when a turn ends without committing it, e.g. after an interrupt. */
function settleStream(view: SessionView): SessionView {
  if (!view.stream.text) return { ...view, stream: EMPTY_STREAM };
  const counter = view.counter + 1;
  const block: Block = { kind: "assistant", id: `n${counter}`, text: view.stream.text };
  return { ...view, counter, stream: EMPTY_STREAM, extras: [...view.extras, { anchor: view.messages.length, block }] };
}

/**
 * The process running the session exited. A turn in progress ended with it
 * and no event will say so; the restarted process reopens the session idle.
 */
export function endedByExit(view: SessionView): SessionView {
  if (!view.busy && !view.pendingRequests.length && !view.progress?.background && view.progress?.state !== "paused") return view;
  const ended = settleStream({
    ...view,
    busy: false,
    turn: null,
    progress: undefined,
    retrying: undefined,
    pendingRequests: [],
    extras: closeMissingRequests(view.extras, []),
  });
  return notice(ended, "warning", "interrupt", tLater("Agent 进程退出了，这一轮停下了"));
}

export function applyEvent(view: SessionView, event: SessionEvent, now = Date.now()): SessionView {
  if (event.type === "state_snapshot") return viewFromState(view.workspaceId, event.state, event.seq, view);
  // Events are numbered per session; anything not newer than the view is already in it.
  if (event.seq <= view.seq) return view;
  const next: SessionView = { ...view, seq: event.seq };
  if (next.retrying && (RETRY_END.has(event.type) || (event.type === "progress_changed" && event.progress.models === 0))) delete next.retrying;

  switch (event.type) {
    case "messages_changed": {
      let out = next;
      // Keeping a recent tail can make the replacement as long as the original.
      const summary = compactSummary(event.messages);
      const compacted = summary !== undefined && (summary !== compactSummary(view.messages) || event.messages[1]?.content !== view.messages[1]?.content);
      if (view.messages.length && (compacted || event.messages.length < view.messages.length)) {
        // The live replacement contains only the summary, marker and retained tail.
        const tail = compacted && summary.endsWith("Recent messages are preserved verbatim.") ? event.messages.slice(2) : [];
        const retained =
          tail.length && tail.length <= view.messages.length && JSON.stringify(view.messages.slice(-tail.length)) === JSON.stringify(tail) ? tail.length : 0;
        out = withRequestBlocks({ ...out, messages: event.messages, archived: [...out.archived, archive(view, retained)], extras: [] });
      }
      const last = event.messages[event.messages.length - 1];
      if (last?.role === "assistant") out = { ...out, stream: EMPTY_STREAM };
      return { ...out, messages: event.messages };
    }
    case "usage_changed":
      return { ...next, usage: event.usage };
    case "permission_grants_changed":
      return { ...next, permissionGrants: event.permissionGrants };
    case "progress_changed": {
      let out = next;
      // Approval and queue time do not belong to execution time.
      for (const step of event.progress.steps) {
        if (step.state !== "running" || !next.tools[step.id] || view.progress?.steps.some((s) => s.id === step.id && s.state === "running")) continue;
        out = patchTool(out, step.id, { startedAt: now });
      }
      return { ...out, progress: event.progress };
    }
    case "auto_review_changed":
      return { ...next, autoReview: event.autoReview };
    case "mode_changed":
      return notice({ ...next, permissionMode: event.mode }, "info", "mode", tLater("已切换到{mode}模式", { mode: modeLabel(event.mode) }));
    case "model_changed":
      return notice(
        { ...next, model: event.model },
        "info",
        "model",
        event.source === "default" ? tLater("模型已恢复默认：{model}", { model: event.model }) : tLater("模型已切换为 {model}", { model: event.model }),
      );
    case "session_cleared":
      return notice(next, "info", "clear", tLater("上下文已清空"));
    case "session_replaced":
      return notice(
        { ...next, id: event.sessionId, messages: event.messages, archived: [], extras: [], reverted: [], stream: EMPTY_STREAM },
        "info",
        "command",
        tLater("已换成另一个会话"),
        tLater("上面是那个会话的内容"),
      );
    case "session_rewound":
      return rewound(next, event);
    case "notice":
      // The committed user bubble already renders successful attachments.
      if (event.tone === "info" && event.title === "Image attached") return next;
      return notice(next, event.tone === "error" ? "danger" : "info", event.tone === "error" ? "error" : "command", event.title, event.body);
    case "turn_started":
      return { ...next, busy: true, turn: { input: event.input, runsModel: event.runsModel }, stream: EMPTY_STREAM };
    case "turn_completed": {
      let out = settleStream({ ...next, busy: false, turn: null });
      if (event.reason === "aborted") out = notice(out, "warning", "interrupt", tLater("已中断"));
      else if (event.reason === "max_turns") out = notice(out, "warning", "interrupt", tLater("达到工具调用轮数上限，这一轮停下了"));
      // The Agent reports the limit as an error first, which already left a notice with the way out.
      else if (event.reason === "blocking_limit" && !hasActions(out.extras.at(-1)?.block))
        out = notice(out, "danger", "error", contextFull(), undefined, { actions: ["compact", "clear"] });
      return out;
    }
    case "turn_failed": {
      const settled = settleStream({ ...next, busy: false, turn: null });
      const model = modelFailure(event.error);
      if (model) return notice(settled, "danger", "error", model.text, model.detail, { actions: ["models"] });
      return notice(settled, "danger", "error", tLater("这一轮出错了"), event.error.message);
    }
    case "text_delta":
      return { ...next, stream: { ...next.stream, text: next.stream.text + event.text } };
    case "thinking_started":
      return { ...next, stream: { ...next.stream, thinking: "", thinkingStartedAt: now, thinkingDone: false } };
    case "thinking_delta":
      return { ...next, stream: { ...next.stream, thinking: (next.stream.thinking ?? "") + event.thinking } };
    case "thinking_completed": {
      const startedAt = next.stream.thinkingStartedAt ?? now;
      return {
        ...next,
        thinkingMs: { ...next.thinkingMs, [thinkingKey(event.thinking)]: now - startedAt },
        stream: { ...next.stream, thinking: event.thinking, thinkingDone: true },
      };
    }
    case "thinking_changed":
      return { ...next, effort: effortOf(event) };
    case "todos_changed":
      return { ...next, todos: event.todos };
    case "tasks_changed":
      return { ...next, tasks: event.tasks };
    case "task_mode_changed":
      return { ...next, taskMode: event.mode };
    case "background_agents_changed":
      return { ...next, backgroundAgents: event.agents };
    case "tool_started": {
      const out = patchTool(next, event.toolUseId, {
        name: event.name,
        render: event.render,
        startedAt: now,
        ...(event.subAgentProgress ? { subagent: event.subAgentProgress } : {}),
      });
      return { ...out, stream: { ...out.stream, tools: [...out.stream.tools, event.toolUseId] } };
    }
    case "tool_input_delta":
      return patchTool(next, event.toolUseId, { inputJson: (next.tools[event.toolUseId]?.inputJson ?? "") + event.partialJson });
    case "stream_restart":
      // The request starts over; what streamed so far is never committed.
      return { ...next, stream: EMPTY_STREAM };
    case "tool_progress":
      if (event.progress.kind === "bash" && event.progress.progress) return patchTool(next, event.toolUseId, { liveOutput: event.progress.progress.output });
      if (event.progress.kind === "subagent" && event.progress.progress) return patchTool(next, event.toolUseId, { subagent: event.progress.progress });
      return next;
    case "tool_completed": {
      // The streamed input JSON is no longer needed once the call has its input.
      const { inputJson: _, ...live } = next.tools[event.toolUseId] ?? { name: event.name };
      return patchTool({ ...next, tools: { ...next.tools, [event.toolUseId]: live } }, event.toolUseId, {
        name: event.name,
        render: event.render,
        input: event.input,
        result: { text: resultText(event.result.content), isError: event.result.isError === true },
        completedAt: now,
      });
    }
    case "request_opened":
      return withRequestBlocks({ ...next, pendingRequests: [...next.pendingRequests.filter((r) => r.id !== event.request.id), event.request] });
    case "request_resolved":
      return {
        ...next,
        pendingRequests: next.pendingRequests.filter((r) => r.id !== event.requestId),
        extras: next.extras.map((e) =>
          e.block.kind === "request" && e.block.id === event.requestId ? { ...e, block: { ...e.block, resolution: event.resolution } } : e,
        ),
      };
    case "api_retry": {
      const { status, record } = retryText(event.message, event.attempt, event.maxRetries);
      // Consecutive retries update one notice instead of stacking.
      if (next.retrying && lastNotice(next)?.retry) next.extras = next.extras.slice(0, -1);
      next.retrying = status;
      return notice(next, "warning", "error", record, event.message, { retry: true });
    }
    case "compacted":
      if (event.trigger === "micro") return next;
      return notice(next, "info", "compact", event.trigger === "auto" ? tLater("上下文已自动压缩") : tLater("上下文已压缩"));
    case "error": {
      const limit = CONTEXT_LIMIT.exec(event.message);
      if (limit) {
        const detail = tLater("估算 {estimated} tokens，上限 {limit}（窗口 {window}）", { estimated: limit[1]!, limit: limit[2]!, window: limit[3]! });
        return notice(next, "danger", "error", contextFull(), detail, { actions: ["compact", "clear"] });
      }
      // A connection setting the Agent could not use (no key, an unset variable): the request never left.
      if (/^API Error: (?:models?\.|model:|configuration:)/.test(event.message))
        return notice(next, "danger", "error", tLater("模型连接配置有问题，请求没有发出"), event.message.replace(/^API Error: /, ""));
      if (/^API Error\b/.test(event.message)) return notice(next, "danger", "error", tLater("模型请求失败"), event.message);
      return notice(next, "danger", "error", event.message);
    }
    case "command_output": {
      const input = next.turn?.input ?? "";
      if (QUIET_COMMANDS.test(input)) return event.kind === "error" ? notice(next, "danger", "error", event.message) : next;
      return notice(next, event.kind === "error" ? "danger" : "info", "command", input || tLater("命令输出"), event.message);
    }
    default:
      return next;
  }
}
