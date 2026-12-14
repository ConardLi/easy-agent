/**
 * `eagent trace`: read a saved session's request and decision records.
 *
 * Read-only. It reads through the SDK's trace reader and starts no runtime:
 * no settings are applied, no retention cleanup runs, and no model, tool,
 * hook, or recorded command is run. Nothing is written.
 */

import { isAgentSdkError } from "../sdk/errors.js";
import { createTraceReader, type TraceReader } from "../sdk/experimental.js";
import type { StoredSessionSummary } from "../sdk/types.js";
import { formatRequestPage, formatTraceTimeline } from "../trace/traceFormat.js";
import type { TraceEntry, TracePage, TraceQuery } from "../trace/traceView.js";

export const TRACE_USAGE = `Usage:
  eagent trace [session] [filters] [--json]   A session's requests and decisions, oldest first
                                              (default: the latest session of this workspace)
  eagent trace [session] --request <id> [--content] [--json]
                                              One request in detail, with the requests and
                                              decisions it led to; --content adds its recorded
                                              body (redacted) at trace.level full
  eagent trace sessions [--limit <n>] [--json]
                                              The saved sessions of this workspace

  A session or request may be given by the start of its id.

Filters:
  --kind <kinds>        request, decision, token_count (comma-separated or repeated)
  --decision <kinds>    permission, hook, compaction, model_route, tool_search, skill, subagent
  --purpose <purposes>  main, subagent, classifier, webFetch, webSearch, compaction
  --turn <id>           One turn's records
  --agent <id>          One sub-agent's records
  --limit <n>           Records per page, 1 to 500 (default 50)
  --cursor <cursor>     Read on after this position (a page's or a record's cursor)
  --all                 Read every page

Exit status: 0 read, 1 the records cannot be read (the error code is printed:
not_found, invalid_argument, trace), 2 the command line is not valid (usage).
Nothing is run or changed.`;

export type TraceCommandErrorCode = "usage" | "not_found" | "invalid_argument" | "trace";

class TraceCommandError extends Error {
  constructor(
    readonly code: TraceCommandErrorCode,
    message: string,
  ) {
    super(message);
  }
}

interface ParsedTraceArgs {
  positional: string[];
  json: boolean;
  all: boolean;
  content: boolean;
  request?: string;
  cursor?: string;
  limit?: number;
  kinds: string[];
  decisionKinds: string[];
  purposes: string[];
  turnId?: string;
  agentId?: string;
}

const LIST_FLAGS = { "--kind": "kinds", "--decision": "decisionKinds", "--purpose": "purposes" } as const;
const VALUE_FLAGS = { "--request": "request", "--cursor": "cursor", "--turn": "turnId", "--agent": "agentId" } as const;

function parseTraceArgs(args: readonly string[]): ParsedTraceArgs {
  const parsed: ParsedTraceArgs = {
    positional: [],
    json: false,
    all: false,
    content: false,
    kinds: [],
    decisionKinds: [],
    purposes: [],
  };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    const [flag, inline] = arg.startsWith("--") && arg.includes("=") ? arg.split(/=(.*)/s, 2) : [arg, undefined];
    const value = () => {
      const next = inline ?? args[++index];
      if (next === undefined || next === "" || (inline === undefined && next.startsWith("--"))) {
        throw new TraceCommandError("usage", `${flag} needs a value.`);
      }
      return next;
    };
    if (flag === "--json") parsed.json = true;
    else if (flag === "--all") parsed.all = true;
    else if (flag === "--content") parsed.content = true;
    else if (flag === "--limit") {
      const raw = value();
      if (!/^\d+$/.test(raw)) throw new TraceCommandError("usage", "--limit needs a whole number.");
      parsed.limit = Number(raw);
    } else if (flag! in LIST_FLAGS) {
      const key = LIST_FLAGS[flag as keyof typeof LIST_FLAGS];
      parsed[key].push(
        ...value()
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean),
      );
    } else if (flag! in VALUE_FLAGS) parsed[VALUE_FLAGS[flag as keyof typeof VALUE_FLAGS]] = value();
    else if (flag!.startsWith("-")) throw new TraceCommandError("usage", `Unknown option ${flag}.`);
    else parsed.positional.push(arg);
  }
  if (parsed.positional.length > 1) throw new TraceCommandError("usage", "Give at most one session.");
  if (parsed.content && parsed.request === undefined) {
    throw new TraceCommandError("usage", "--content goes with --request.");
  }
  if (parsed.all && parsed.cursor !== undefined)
    throw new TraceCommandError("usage", "--all reads from the start; drop --cursor.");
  return parsed;
}

const FULL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The session an argument names: a full id, the start of one, or (none) the latest. */
async function sessionOf(reader: TraceReader, argument: string | undefined): Promise<string> {
  if (argument !== undefined && FULL_ID.test(argument)) return argument;
  const sessions = await reader.listSessions();
  if (argument === undefined) {
    const latest = sessions[0];
    if (!latest) throw new TraceCommandError("not_found", "This workspace has no saved sessions.");
    return latest.sessionId;
  }
  const matches = sessions.filter((session) => session.sessionId.startsWith(argument));
  if (matches.length === 1) return matches[0]!.sessionId;
  if (matches.length === 0) throw new TraceCommandError("not_found", `No saved session ${argument} in this workspace.`);
  throw new TraceCommandError(
    "invalid_argument",
    `${argument} could be ${matches.length} sessions: ${matches.map((session) => session.sessionId).join(", ")}.`,
  );
}

/** Every page of a query, in one page: entries in order, counts added up, the last cursor. */
async function readAll(reader: TraceReader, sessionId: string, query: TraceQuery): Promise<TracePage> {
  const pages: TracePage[] = [];
  let cursor = query.cursor;
  let hasMore = true;
  while (hasMore) {
    const page = await reader.readTrace(sessionId, { ...query, ...(cursor !== undefined ? { cursor } : {}) });
    pages.push(page);
    cursor = page.cursor;
    hasMore = page.hasMore;
  }
  const last = pages[pages.length - 1]!;
  return {
    ...last,
    entries: pages.flatMap((page) => page.entries),
    skippedLines: pages.reduce((sum, page) => sum + page.skippedLines, 0),
    dropped: pages.reduce((sum, page) => sum + page.dropped, 0),
  };
}

/** The request an argument names: its full id, or the start of the id of one request of the session. */
async function requestOf(reader: TraceReader, sessionId: string, argument: string): Promise<string> {
  if (FULL_ID.test(argument)) return argument;
  const page = await readAll(reader, sessionId, { kinds: ["request"], limit: 500 });
  const ids = page.entries
    .filter((entry): entry is Extract<TraceEntry, { kind: "request" }> => entry.kind === "request")
    .map((entry) => entry.request.requestId)
    .filter((id) => id.startsWith(argument));
  if (ids.length === 1) return ids[0]!;
  if (ids.length === 0) throw new TraceCommandError("not_found", `Session ${sessionId} has no request ${argument}.`);
  throw new TraceCommandError("invalid_argument", `${argument} could be ${ids.length} requests: ${ids.join(", ")}.`);
}

function formatSessions(sessions: readonly StoredSessionSummary[]): string {
  if (sessions.length === 0) return "This workspace has no saved sessions.";
  return sessions
    .map((session) => {
      const label = session.title ?? session.firstPrompt ?? "";
      const text = label.length > 60 ? `${label.slice(0, 57)}...` : label;
      return `${session.sessionId}  ${session.updatedAt}  ${String(session.messageCount).padStart(4)} messages  ${text}`;
    })
    .join("\n");
}

function write(text: string): void {
  process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
}

export async function runTraceCommand(args: readonly string[], cwd = process.cwd()): Promise<number> {
  let json = args.includes("--json");
  try {
    if (args.includes("--help") || args.includes("-h")) {
      write(TRACE_USAGE);
      return 0;
    }
    const parsed = parseTraceArgs(args);
    json = parsed.json;
    const reader = createTraceReader({ cwd });

    if (parsed.positional[0] === "sessions") {
      const sessions = await reader.listSessions(parsed.limit);
      write(json ? JSON.stringify(sessions, null, 2) : formatSessions(sessions));
      return 0;
    }

    const sessionId = await sessionOf(reader, parsed.positional[0]);
    if (parsed.request !== undefined) {
      const requestId = await requestOf(reader, sessionId, parsed.request);
      const page = await readAll(reader, sessionId, { requestId, content: parsed.content });
      if (!page.entries.length && !page.missing) {
        throw new TraceCommandError("not_found", `Session ${sessionId} has no request ${requestId}.`);
      }
      write(json ? JSON.stringify(page, null, 2) : formatRequestPage(page, requestId));
      return 0;
    }

    const query: TraceQuery = {
      limit: parsed.limit ?? 50,
      ...(parsed.cursor !== undefined ? { cursor: parsed.cursor } : {}),
      ...(parsed.kinds.length > 0 ? { kinds: parsed.kinds as TraceQuery["kinds"] } : {}),
      ...(parsed.decisionKinds.length > 0
        ? { decisionKinds: parsed.decisionKinds as TraceQuery["decisionKinds"] }
        : {}),
      ...(parsed.purposes.length > 0 ? { purposes: parsed.purposes as TraceQuery["purposes"] } : {}),
      ...(parsed.turnId !== undefined ? { turnId: parsed.turnId } : {}),
      ...(parsed.agentId !== undefined ? { agentId: parsed.agentId } : {}),
    };
    const page = parsed.all ? await readAll(reader, sessionId, query) : await reader.readTrace(sessionId, query);
    write(
      json
        ? JSON.stringify(page, null, 2)
        : formatTraceTimeline(page, { more: `More records: add --cursor ${page.cursor}, or --all.` }),
    );
    return 0;
  } catch (error) {
    const code: TraceCommandErrorCode =
      error instanceof TraceCommandError
        ? error.code
        : isAgentSdkError(error) && (error.code === "not_found" || error.code === "invalid_argument")
          ? error.code
          : "trace";
    const message = error instanceof Error ? error.message : String(error);
    if (json) write(JSON.stringify({ error: { code, message } }, null, 2));
    else
      process.stderr.write(`[easy-agent] trace: ${message} (${code})\n${code === "usage" ? `${TRACE_USAGE}\n` : ""}`);
    return code === "usage" ? 2 : 1;
  }
}
