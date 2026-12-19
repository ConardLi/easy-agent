import { getLocale, t } from "../../shared/i18n";
import type { DiffLine } from "../agent/viewModel";

let counter = 0;
export const uid = (prefix = "id"): string => `${prefix}_${Date.now().toString(36)}${(counter++).toString(36)}`;

export function relativeTime(at: number, now = Date.now()): string {
  const diff = Math.max(0, now - at);
  const min = Math.floor(diff / 60_000);
  if (min < 1) return t("刚刚");
  if (min < 60) return t("{count} 分钟前", { count: min });
  const hours = Math.floor(min / 60);
  if (hours < 24) return t("{count} 小时前", { count: hours });
  const days = Math.floor(hours / 24);
  if (days === 1) return t("昨天");
  if (days < 7) return t("{count} 天前", { count: days });
  return new Intl.DateTimeFormat(getLocale(), { month: "short", day: "numeric" }).format(at);
}

export function shortTime(at: number, now = Date.now()): string {
  const d = new Date(at);
  const sameDay = new Date(now).toDateString() === d.toDateString();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  if (sameDay) return `${hh}:${mm}`;
  const days = Math.floor((now - at) / 86_400_000);
  if (days < 7) return relativeTime(at, now);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export type DayBucket = "pinned" | "today" | "yesterday" | "week" | "earlier";

export function dayBucket(at: number, now = Date.now()): Exclude<DayBucket, "pinned"> {
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  const today = startOfToday.getTime();
  if (at >= today) return "today";
  if (at >= today - 86_400_000) return "yesterday";
  if (at >= today - 7 * 86_400_000) return "week";
  return "earlier";
}

/** The heading of a group of sessions in the sidebar. */
export function dayBucketLabel(bucket: DayBucket): string {
  return { pinned: t("置顶"), today: t("今天"), yesterday: t("昨天"), week: t("过去 7 天"), earlier: t("更早") }[bucket];
}

export function tokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k`;
  return String(n);
}

export const money = (n: number): string => `$${n < 1 ? n.toFixed(3) : n.toFixed(2)}`;

export function duration(ms: number): string {
  if (ms < 1000) return `${Math.max(1, Math.round(ms / 100) / 10)}s`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m ${s % 60}s`;
}

/**
 * Parse a unified-diff body (lines starting with ` `, `+`, `-`, or `@@`) into
 * numbered lines. `@@ -12,6 +12,9 @@` headers reset the counters.
 */
export function parsePatch(patch: string): { lines: DiffLine[]; added: number; removed: number } {
  const lines: DiffLine[] = [];
  let oldNo = 1;
  let newNo = 1;
  let added = 0;
  let removed = 0;
  for (const raw of patch.replace(/^\n/, "").replace(/\n$/, "").split("\n")) {
    if (raw.startsWith("@@")) {
      const m = /-(\d+)(?:,\d+)? \+(\d+)/.exec(raw);
      if (m) {
        oldNo = Number(m[1]);
        newNo = Number(m[2]);
      }
      lines.push({ type: "hunk", text: raw });
    } else if (raw.startsWith("+")) {
      lines.push({ type: "add", text: raw.slice(1), newNo: newNo++ });
      added++;
    } else if (raw.startsWith("-")) {
      lines.push({ type: "del", text: raw.slice(1), oldNo: oldNo++ });
      removed++;
    } else {
      lines.push({ type: "ctx", text: raw.slice(1), oldNo: oldNo++, newNo: newNo++ });
    }
  }
  return { lines, added, removed };
}

/** Paths come from the Agent as the platform writes them: `/` on macOS and Linux, `\\` (or `/`) on Windows. */
const SEPARATOR = /[\\/]/;

export const basename = (p: string): string => p.split(SEPARATOR).pop() ?? p;

/** Everything before the last separator, with the separators as written. */
export function dirname(p: string): string {
  const cut = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  return cut < 0 ? "" : p.slice(0, cut);
}

/** A path under the home directory written as `~/…`; anything else as it is. */
export function shortPath(path: string, home: string): string {
  const inside = home ? relativeTo(path, home) : null;
  if (inside === null) return path;
  return inside ? `~/${inside}` : "~";
}

/** `path` relative to `root` with `/` between the parts, or null when it is not inside `root`. Windows drive letters and separators compare loosely. */
export function relativeTo(path: string, root: string): string | null {
  if (!root) return null;
  const windows = /^[A-Za-z]:[\\/]/.test(root) || root.startsWith("\\\\");
  const norm = (p: string) => (windows ? p.replace(/\\/g, "/").toLowerCase() : p);
  const base = norm(root).replace(/\/+$/, "");
  const full = norm(path);
  if (full === base) return "";
  if (!full.startsWith(`${base}/`)) return null;
  return path.slice(base.length + 1).replace(/\\/g, "/");
}

export function languageOf(path: string): string {
  const ext = path.split(".").pop() ?? "";
  return (
    ({ ts: "ts", tsx: "tsx", js: "js", mjs: "js", json: "json", md: "md", css: "css", sh: "bash", yml: "yaml", yaml: "yaml" } as Record<string, string>)[ext] ??
    "text"
  );
}
