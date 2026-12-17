/**
 * What the timeline shows of a session's records. Pure functions over the
 * pages `session/trace` returns; nothing here calls the Agent.
 */

import type {
  DecisionKind,
  DecisionRecord,
  RequestPurpose,
  TraceContentStatus,
  TraceEntry,
  TracePage,
  TraceQuery,
  TraceRequestSummary,
} from "../../../shared/agent";
import { getLocale, t, tc } from "../../../shared/i18n";
import type { ConfigureTarget } from "../requests/model";

export type RequestEntry = Extract<TraceEntry, { kind: "request" }>;
export type DecisionEntry = Extract<TraceEntry, { kind: "decision" }>;
export type TokenCountEntry = Extract<TraceEntry, { kind: "token_count" }>;

/** A record opened from the list or from another record; the timeline keeps a stack of them. */
export type TimelineScreen = { type: "request"; requestId: string } | { type: "decision"; entry: DecisionEntry };

export type TimelineKind = "all" | "request" | "decision";

export interface TimelineFilter {
  kind: TimelineKind;
  /** With `kind: "request"`: one purpose. */
  purpose?: RequestPurpose;
  /** With `kind: "decision"`: one kind. */
  decisionKind?: DecisionKind;
}

export const PAGE_SIZE = 100;

export const PURPOSES: readonly RequestPurpose[] = ["main", "subagent", "classifier", "webFetch", "webSearch", "compaction"];

/** A request purpose's name; one the client doesn't know is shown as sent. */
export function purposeLabel(purpose: string): string {
  const labels: Record<RequestPurpose, string> = {
    main: t("主请求"),
    subagent: t("子 Agent"),
    classifier: t("分类器"),
    webFetch: t("网页读取"),
    webSearch: t("网页搜索"),
    compaction: t("压缩摘要"),
  };
  return labels[purpose as RequestPurpose] ?? purpose;
}

export const DECISION_KINDS: readonly DecisionKind[] = ["permission", "hook", "compaction", "model_route", "tool_search", "skill", "subagent"];

/** A decision kind's name; one the client doesn't know is shown as sent. */
export function decisionLabel(kind: string): string {
  const labels: Record<DecisionKind, string> = {
    permission: tc("权限", "one"),
    hook: "Hook",
    compaction: t("压缩"),
    model_route: t("模型路由"),
    tool_search: t("工具搜索"),
    skill: tc("技能", "one"),
    subagent: t("子 Agent"),
  };
  return labels[kind as DecisionKind] ?? kind;
}

/** What was kept of a request's body. */
export function contentLabel(status: TraceContentStatus): string {
  return {
    none: t("没有记录正文（trace.level 为 summary 时只记摘要）"),
    skipped: t("正文超出记录文件的预算，没有保存"),
    recorded: t("已记录正文"),
    incomplete: t("正文不完整：写入失败或被截断，无法还原"),
    omitted: t("正文超过单页上限，没有随这一页读出"),
  }[status];
}

/** The same, in a word, for a list row. */
export function contentShort(status: TraceContentStatus): string {
  return { none: "", skipped: t("正文未保存"), recorded: t("正文已记录"), incomplete: t("正文不完整"), omitted: t("正文较大") }[status];
}

/** The query a filter makes, without the cursor. */
export function queryOf(filter: TimelineFilter): Omit<TraceQuery, "signal" | "cursor"> {
  if (filter.kind === "request") return { limit: PAGE_SIZE, kinds: ["request", "token_count"], ...(filter.purpose ? { purposes: [filter.purpose] } : {}) };
  if (filter.kind === "decision") return { limit: PAGE_SIZE, kinds: ["decision"], ...(filter.decisionKind ? { decisionKinds: [filter.decisionKind] } : {}) };
  return { limit: PAGE_SIZE };
}

export const filterKey = (filter: TimelineFilter) => `${filter.kind}:${filter.purpose ?? ""}:${filter.decisionKind ?? ""}`;

export function entryId(entry: TraceEntry): string {
  if (entry.kind === "request") return `request:${entry.request.requestId}`;
  if (entry.kind === "decision") return `decision:${entry.decision.decisionId}`;
  return `token_count:${entry.requestId}`;
}

/** What the record file and the pages read so far say beyond the records. */
export interface PageNotes {
  level?: TracePage["level"];
  source?: TracePage["source"];
  missing: boolean;
  skippedLines: number;
  incompleteTail: boolean;
  dropped: number;
  missed: number;
  writeErrors?: TracePage["writeErrors"];
}

export const EMPTY_NOTES: PageNotes = { missing: false, skippedLines: 0, incompleteTail: false, dropped: 0, missed: 0 };

/** Notes after reading one more page. Counts add up; the file's state is the latest page's. */
export function mergeNotes(notes: PageNotes, page: TracePage): PageNotes {
  return {
    level: page.level ?? notes.level,
    source: page.source,
    missing: page.missing === true,
    skippedLines: notes.skippedLines + page.skippedLines,
    incompleteTail: page.incompleteTail,
    dropped: notes.dropped + page.dropped,
    missed: notes.missed + (page.missed ?? 0),
    ...(page.writeErrors ? { writeErrors: page.writeErrors } : notes.writeErrors ? { writeErrors: notes.writeErrors } : {}),
  };
}

/** Sentences for the notes, in the order they matter. */
export function noteLines(notes: PageNotes, empty: boolean): { tone: "warn" | "info"; text: string }[] {
  const lines: { tone: "warn" | "info"; text: string }[] = [];
  if (notes.missing) {
    lines.push({
      tone: "info",
      text:
        notes.level === "off"
          ? t("这个会话的 trace.level 是 off，不写记录文件。")
          : notes.level
            ? t("还没有记录文件：这个会话还没发出请求，也没有做出决定。")
            : t("没有记录文件：可能当时 trace.level 是 off，或者文件已按 cleanupPeriodDays 清理。"),
    });
  }
  if (notes.source === "memory") lines.push({ tone: "info", text: t("这个会话不保存记录文件，这里只有内存中最近的记录。") });
  if (notes.missed > 0) lines.push({ tone: "warn", text: t("{count} 条记录在读取前已被挤出内存。", { count: notes.missed }) });
  if (notes.dropped > 0) lines.push({ tone: "warn", text: t("写入时丢失了 {count} 条记录（等待写入的记录过多）。", { count: notes.dropped }) });
  if (notes.writeErrors && (notes.writeErrors.dropped > 0 || notes.writeErrors.failedWrites > 0)) {
    const { failedWrites, dropped, lastError } = notes.writeErrors;
    lines.push({
      tone: "warn",
      text: lastError
        ? t("本次打开以来有 {failures} 次写入失败、{count} 条记录没写入：{error}", { failures: failedWrites, count: dropped, error: lastError })
        : t("本次打开以来有 {failures} 次写入失败、{count} 条记录没写入。", { failures: failedWrites, count: dropped }),
    });
  }
  if (notes.skippedLines > 0) lines.push({ tone: "warn", text: t("跳过了 {count} 行无法解析的记录。", { count: notes.skippedLines }) });
  if (notes.incompleteTail) lines.push({ tone: "info", text: t("文件末尾有一条记录还在写入，写完后会显示。") });
  if (empty && lines.length === 0) lines.push({ tone: "info", text: t("还没有记录。发送消息后，每个模型请求和 Agent 做出的决定都会出现在这里。") });
  return lines;
}

export const number = (n: number) => n.toLocaleString("en-US");

export function seconds(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
}

export function clockOf(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString(getLocale(), { hour12: false });
}

/** Bytes of the body sent, the way the context panel counts them. */
export function requestBytes(request: TraceRequestSummary): number {
  return request.wireBytes ?? request.bodyBytes ?? request.system.bytes + request.tools.bytes + request.messages.bytes;
}

/** Estimated input tokens of the three parts. */
export function estimatedTokens(request: TraceRequestSummary): number {
  return request.system.tokens + request.tools.tokens + request.messages.tokens;
}

/** The provider's input tokens, cache reads and writes included, as the context panel counts them; undefined before the result. */
export function providerInputTokens(request: TraceRequestSummary): number | undefined {
  const usage = request.result?.usage;
  if (!usage) return undefined;
  return usage.input_tokens + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
}

export function requestSummary(request: TraceRequestSummary): string {
  const parts = [request.model.sent];
  const input = providerInputTokens(request);
  parts.push(input !== undefined ? t("输入 {tokens}", { tokens: number(input) }) : t("≈{tokens} 估算", { tokens: number(estimatedTokens(request)) }));
  if (request.result) {
    parts.push(t("输出 {tokens}", { tokens: number(request.result.usage.output_tokens) }));
    parts.push(seconds(request.result.durationMs));
  }
  return parts.join(" · ");
}

/** A request's state in one word: failed, stopped early, retried, or finished. */
export function requestOutcome(request: TraceRequestSummary): { tone: "ok" | "warn" | "danger" | "muted"; text: string } {
  const result = request.result;
  if (!result) return { tone: "muted", text: t("没有结果") };
  if (result.error) return { tone: "danger", text: t("失败 · {error}", { error: result.error }) };
  if (result.retries.length > 0) return { tone: "warn", text: t("重试 {count} 次", { count: result.retries.length }) };
  if (result.stopReason === "max_tokens") return { tone: "warn", text: t("达到输出上限") };
  return { tone: "ok", text: result.stopReason };
}

export function decisionSummary(decision: DecisionRecord): string {
  switch (decision.kind) {
    case "permission": {
      const { tool, checked, mode, step } = decision.detail;
      return step
        ? t("{tool} · {outcome}（检查结果 {checked}，模式 {mode}，{step}）", { tool, outcome: decision.outcome, checked, mode, step })
        : t("{tool} · {outcome}（检查结果 {checked}，模式 {mode}）", { tool, outcome: decision.outcome, checked, mode });
    }
    case "hook": {
      const { detail } = decision;
      const summary = `${detail.event}${detail.matcher ? `[${detail.matcher}]` : ""} · ${detail.hook} · ${decision.outcome}`;
      return detail.exitCode !== undefined ? t("{summary}，退出码 {code}", { summary, code: detail.exitCode }) : summary;
    }
    case "compaction": {
      const { detail } = decision;
      const messages =
        detail.messagesAfter !== undefined
          ? t("{before} → {after} 条消息", { before: detail.messagesBefore, after: detail.messagesAfter })
          : t("{count} 条消息", { count: detail.messagesBefore });
      return `${detail.trigger} · ${decision.outcome} · ${messages}`;
    }
    case "model_route": {
      const { detail } = decision;
      const from = detail.model ? t("来自 {source}（{model}）", { source: detail.chosen, model: detail.model }) : t("来自 {source}", { source: detail.chosen });
      return `${detail.role} · ${decision.outcome} · ${from}`;
    }
    case "tool_search": {
      const { detail } = decision;
      return detail.loaded.length > 0
        ? t("{mode} · 加载 {tools} / 共 {count} 个延迟工具", { mode: detail.mode, tools: detail.loaded.join(", "), count: detail.deferredTools })
        : t("{mode} · 加载 无 / 共 {count} 个延迟工具", { mode: detail.mode, count: detail.deferredTools });
    }
    case "skill": {
      const { skill, via, mode, action } = decision.detail;
      if (action === "invoked") return mode ? t("{skill} · 调用（{via}，{mode}）", { skill, via, mode }) : t("{skill} · 调用（{via}）", { skill, via });
      return mode ? t("{skill} · 激活（{via}，{mode}）", { skill, via, mode }) : t("{skill} · 激活（{via}）", { skill, via });
    }
    case "subagent": {
      const { detail } = decision;
      const parts = [detail.name, `Agent ${detail.harness.name}`, detail.model, t("{count} 个工具", { count: detail.tools.length })];
      if (detail.narrowed.length > 0) parts.push(t("{count} 项受上级限制", { count: detail.narrowed.length }));
      return parts.join(" · ");
    }
  }
}

/** Where a decision's deciding component is configured. */
export function decisionTarget(decision: DecisionRecord): ConfigureTarget | undefined {
  switch (decision.kind) {
    case "permission":
      return { tab: "other", row: "permissions.mode" };
    case "hook":
      return { tab: "resources", row: "hooks.enabled" };
    case "compaction":
      return { tab: "compaction", row: "compaction.auto" };
    case "model_route": {
      const role = decision.detail.role;
      return { tab: "other", row: role === "background" || role === "think" || role === "classifier" ? `model.roles.${role}` : "model.main" };
    }
    case "tool_search":
      return { tab: "features", row: "features.toolSearch" };
    case "skill":
      return { tab: "skills", row: `skills:${decision.detail.skill}` };
    case "subagent":
      return { tab: "agents", row: `agents:${decision.detail.name}` };
  }
}

/** Where what made a request is configured; the main loop's requests are shown by the context panel instead. */
export function requestTarget(request: TraceRequestSummary): ConfigureTarget | undefined {
  switch (request.purpose) {
    case "subagent":
      return request.agent ? { tab: "agents", row: `agents:${request.agent.type}` } : { tab: "agents" };
    case "classifier":
      return { tab: "other", row: "model.roles.classifier" };
    case "webFetch":
      return { tab: "tools", row: "tools:WebFetch" };
    case "webSearch":
      return { tab: "tools", row: "tools:WebSearch" };
    case "compaction":
      return { tab: "compaction", row: "compaction.auto" };
    default:
      return undefined;
  }
}

export interface TimelineRow {
  id: string;
  entry: RequestEntry | DecisionEntry | TokenCountEntry;
  /** Rows above it that it belongs to: a request it was made for or a decision it led to. */
  depth: number;
}

/**
 * The rows of the loaded entries. A token count of a loaded request folds
 * into that request; a record whose parent request is loaded is indented
 * under it.
 */
export function timelineRows(entries: readonly TraceEntry[]): { rows: TimelineRow[]; counts: Map<string, TokenCountEntry["tokenCount"]> } {
  const counts = new Map<string, TokenCountEntry["tokenCount"]>();
  const requests = new Set<string>();
  for (const entry of entries) if (entry.kind === "request") requests.add(entry.request.requestId);
  for (const entry of entries) if (entry.kind === "token_count" && requests.has(entry.requestId)) counts.set(entry.requestId, entry.tokenCount);
  const depthOf = new Map<string, number>();
  const rows: TimelineRow[] = [];
  for (const entry of entries) {
    if (entry.kind === "token_count" && requests.has(entry.requestId)) continue;
    const parent = entry.kind === "request" ? entry.request.parentRequestId : entry.kind === "decision" ? entry.decision.parentRequestId : entry.requestId;
    const depth = parent !== undefined && depthOf.has(parent) ? Math.min((depthOf.get(parent) ?? 0) + 1, 3) : 0;
    if (entry.kind === "request") depthOf.set(entry.request.requestId, depth);
    rows.push({ id: entryId(entry), entry, depth });
  }
  return { rows, counts };
}

/** Readable JSON of a body, cut at `limit` characters. */
export function bodyText(value: unknown, limit = 200_000): { text: string; cut: boolean } {
  const text = JSON.stringify(value, null, 2) ?? "null";
  return text.length > limit ? { text: text.slice(0, limit), cut: true } : { text, cut: false };
}
