import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { constants, type Dirent } from "node:fs";
import { openNoFollow } from "../utils/noFollowOpen.js";
import type { MessageParam } from "@anthropic-ai/sdk/resources/messages.js";
import type { Usage } from "../types/message.js";
import { getProjectPathInfo } from "../context/memory/memdir.js";
import { getEasyAgentHome } from "../utils/paths.js";
import { appendPrivateFile, ensurePrivateDirectory, writePrivateFile } from "../utils/privateData.js";
import { PersistentDataError, withFileLock } from "../utils/atomicFile.js";
import { defineRuntimeState, runtimeScopeClosed } from "../state/runtimeScope.js";
import { rememberThinkingOrigin, savedThinkingOrigin } from "../services/api/thinkingHistory.js";
import { compactedHistory } from "./compactedHistory.js";

const MAX_SESSIONS = 20;

/** Default transcript retention when `cleanupPeriodDays` is unset. */
export const DEFAULT_CLEANUP_PERIOD_DAYS = 30;

// ─── persistence policy (set once at startup) ────────────────────────────
//
// `cleanupPeriodDays: 0` disables session persistence entirely: no transcripts
// are written and existing ones are deleted at startup. The write primitives
// check this runtime-level flag so every call site (queryEngine, hooks,
// compaction) honors it without threading a parameter through each one.

const persistence = defineRuntimeState("sessionPersistence", () => ({ enabled: true, configured: false }));

/** Enable/disable transcript writes for this runtime (driven by cleanupPeriodDays). */
export function configureSessionPersistence(enabled: boolean): void {
  persistence().enabled = enabled;
  persistence().configured = true;
}

export function isSessionPersistenceEnabled(): boolean {
  const cell = persistence();
  // A closed runtime reads fresh defaults; it must not start writing again.
  if (runtimeScopeClosed() && !cell.configured) return false;
  return cell.enabled;
}

export interface SessionPaths {
  rootDir: string;
  projectDir: string;
  transcriptPath: string;
  latestPath: string;
}

/**
 * The Agent a session runs with: its name, the hash of its resolved settings,
 * and a digest of each setting, so a later resume can tell which ones changed.
 */
export interface SessionHarnessRecord {
  name: string;
  hash: string;
  keys: Record<string, string>;
}

export interface SessionMetadata {
  sessionId: string;
  cwd: string;
  startedAt: string;
  updatedAt: string;
  model: string;
  harness?: SessionHarnessRecord;
}

export interface SessionSummary {
  sessionId: string;
  cwd: string;
  startedAt: string;
  updatedAt: string;
  model: string;
  /** The Agent the session runs with; `default` without a hash for sessions saved before Agents were recorded. */
  harness: { name: string; hash?: string };
  messageCount: number;
  totalUsage: Usage;
  /** The first user prompt, used as a human-readable label (may be empty). */
  firstPrompt: string;
  /** The session's title, if it has one. */
  title?: string;
  /** Who gave the title: the user, or the model after the first turn. */
  titleSource?: TitleSource;
  /** Set aside: left out of session lists unless they ask for archived sessions. */
  archived?: boolean;
}

export type TitleSource = "user" | "generated";

/**
 * Serialized file-history snapshot persisted to the transcript so
 * `/rewind` survives `--resume`. Structurally matches fileHistory.ts's
 * FileHistoryBackup / FileHistorySnapshot (kept local here to avoid a
 * session↔session import cycle).
 */
export interface FileHistoryBackupRecord {
  backupFileName: string | null;
  version: number;
  backupTime: string;
}
export interface FileHistorySnapshotRecord {
  messageId: string;
  trackedFileBackups: Record<string, FileHistoryBackupRecord>;
  timestamp: string;
}

export type TranscriptEntry =
  /**
   * The first record of a session. Another one is appended when a resume
   * binds the session to a different Agent, or the same Agent with changed
   * settings; its `harness` replaces the earlier one. An explicit profile selection is
   * appended as `modelProfile`; original identity fields and messages stay
   * intact, and earlier readers can still read the transcript.
   */
  | {
      type: "session_meta";
      sessionId: string;
      cwd: string;
      startedAt: string;
      model: string;
      /** A profile explicitly selected when reopening this conversation. */
      modelProfile?: string;
      harness?: SessionHarnessRecord;
    }
  | { type: "message"; timestamp: string; role: "user" | "assistant"; message: MessageParam; messageId?: string }
  | {
      type: "tool_event";
      timestamp: string;
      name: string;
      phase: "start" | "done";
      resultLength?: number;
      isError?: boolean;
    }
  | { type: "usage"; timestamp: string; turn: Usage; total: Usage }
  | { type: "system"; timestamp: string; level: "info" | "error"; message: string }
  | {
      /**
       * A boundary: resume starts from the messages written after the last
       * one. Compaction writes the compacted conversation after it; clearing
       * the context (`/clear`, a plan approved with a context clear) writes
       * none and marks `reason: "clear"`; rewinding to an earlier message
       * writes the messages before it and marks `reason: "rewind"`. Readers
       * that predate `reason` treat both as a manual compaction.
       */
      type: "compaction";
      timestamp: string;
      trigger: "auto" | "manual";
      reason?: "clear" | "rewind";
    }
  | { type: "file_history_snapshot"; timestamp: string; snapshot: FileHistorySnapshotRecord }
  /**
   * A files-only rewind restored the edits of these tool calls; the
   * conversation still holds them. Not a boundary: it holds across later
   * segments for as long as the calls stay in the conversation.
   */
  | { type: "files_rewound"; timestamp: string; toolUseIds: string[] };

export interface RestoredSession {
  summary: SessionSummary;
  /** The Agent the session runs with, as recorded; null for sessions saved before Agents were recorded. */
  harness: SessionHarnessRecord | null;
  messages: MessageParam[];
  /** Id of the user turn that added each message, aligned with `messages`; null when unknown. */
  messageIds: (string | null)[];
  /** Reconstructed file-history snapshots (chronological), if any. */
  fileHistorySnapshots: FileHistorySnapshotRecord[];
  /** Tool calls in `messages` whose file edits a files-only rewind restored. */
  revertedToolUses: string[];
}

function createEmptyUsage(): Usage {
  return {
    input_tokens: 0,
    output_tokens: 0,
  };
}

function isUsage(value: unknown): value is Usage {
  if (!value || typeof value !== "object") return false;
  const usage = value as Record<string, unknown>;
  return typeof usage.input_tokens === "number" && typeof usage.output_tokens === "number";
}

function isMessageParam(value: unknown): value is MessageParam {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (record.role === "user" || record.role === "assistant") && "content" in record;
}

/** A well-formed Agent record, or undefined; a malformed one is left out rather than failing the transcript. */
function harnessRecordOf(value: unknown): SessionHarnessRecord | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { name, hash, keys } = value as Record<string, unknown>;
  if (typeof name !== "string" || !name || typeof hash !== "string") return undefined;
  const digests =
    keys && typeof keys === "object" && !Array.isArray(keys)
      ? Object.fromEntries(
          Object.entries(keys).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
        )
      : {};
  return { name, hash, keys: digests };
}

type SessionMetaEntry = Extract<TranscriptEntry, { type: "session_meta" }>;

/** Original metadata, with the latest explicitly selected profile and Agent. */
function sessionMetaOf(
  entries: readonly TranscriptEntry[],
): { meta: SessionMetaEntry; harness: SessionHarnessRecord | null } | null {
  const metas = entries.filter((entry): entry is SessionMetaEntry => entry.type === "session_meta");
  const meta = metas[0];
  if (!meta) return null;
  const latest = [...metas].reverse().find((entry) => entry.harness);
  const profile = [...metas].reverse().find((entry) => entry.modelProfile)?.modelProfile;
  return { meta: profile ? { ...meta, model: profile } : meta, harness: latest?.harness ?? null };
}

function harnessSummaryOf(record: SessionHarnessRecord | null): SessionSummary["harness"] {
  return record ? { name: record.name, hash: record.hash } : { name: "default" };
}

function parseJsonLine(line: string): TranscriptEntry | null {
  try {
    const parsed = JSON.parse(line) as Record<string, unknown>;

    if (parsed.type === "session_meta") {
      if (
        typeof parsed.sessionId === "string" &&
        typeof parsed.cwd === "string" &&
        typeof parsed.startedAt === "string" &&
        typeof parsed.model === "string"
      ) {
        const harness = harnessRecordOf(parsed.harness);
        return {
          type: "session_meta",
          sessionId: parsed.sessionId,
          cwd: parsed.cwd,
          startedAt: parsed.startedAt,
          model: parsed.model,
          ...(typeof parsed.modelProfile === "string" && parsed.modelProfile
            ? { modelProfile: parsed.modelProfile }
            : {}),
          ...(harness ? { harness } : {}),
        };
      }
      return null;
    }

    if (parsed.type === "message") {
      if (
        typeof parsed.timestamp === "string" &&
        (parsed.role === "user" || parsed.role === "assistant") &&
        isMessageParam(parsed.message)
      ) {
        if (parsed.message.role === "assistant") rememberThinkingOrigin(parsed.message.content, parsed.thinkingOrigin);
        return {
          type: "message",
          timestamp: parsed.timestamp,
          role: parsed.role,
          message: parsed.message,
          // Optional for back-compat: transcripts written before file
          // history existed have no per-message id. Snapshots bind to this
          // id, so resume relies on it being preserved when present.
          ...(typeof parsed.messageId === "string" ? { messageId: parsed.messageId } : {}),
        };
      }
      return null;
    }

    if (parsed.type === "tool_event") {
      if (
        typeof parsed.timestamp === "string" &&
        typeof parsed.name === "string" &&
        (parsed.phase === "start" || parsed.phase === "done")
      ) {
        return {
          type: "tool_event",
          timestamp: parsed.timestamp,
          name: parsed.name,
          phase: parsed.phase,
          ...(typeof parsed.resultLength === "number" ? { resultLength: parsed.resultLength } : {}),
          ...(typeof parsed.isError === "boolean" ? { isError: parsed.isError } : {}),
        };
      }
      return null;
    }

    if (parsed.type === "usage") {
      if (typeof parsed.timestamp === "string" && isUsage(parsed.turn) && isUsage(parsed.total)) {
        return {
          type: "usage",
          timestamp: parsed.timestamp,
          turn: parsed.turn,
          total: parsed.total,
        };
      }
      return null;
    }

    if (parsed.type === "system") {
      if (
        typeof parsed.timestamp === "string" &&
        (parsed.level === "info" || parsed.level === "error") &&
        typeof parsed.message === "string"
      ) {
        return {
          type: "system",
          timestamp: parsed.timestamp,
          level: parsed.level,
          message: parsed.message,
        };
      }
      return null;
    }

    if (parsed.type === "compaction") {
      if (typeof parsed.timestamp === "string" && (parsed.trigger === "auto" || parsed.trigger === "manual")) {
        return {
          type: "compaction",
          timestamp: parsed.timestamp,
          trigger: parsed.trigger,
          ...(parsed.reason === "clear" || parsed.reason === "rewind" ? { reason: parsed.reason } : {}),
        };
      }
      return null;
    }

    if (parsed.type === "file_history_snapshot") {
      const snap = parsed.snapshot as Record<string, unknown> | undefined;
      if (
        typeof parsed.timestamp === "string" &&
        snap &&
        typeof snap === "object" &&
        typeof snap.messageId === "string" &&
        typeof snap.trackedFileBackups === "object" &&
        snap.trackedFileBackups !== null &&
        typeof snap.timestamp === "string"
      ) {
        return {
          type: "file_history_snapshot",
          timestamp: parsed.timestamp,
          snapshot: snap as unknown as FileHistorySnapshotRecord,
        };
      }
      return null;
    }

    if (parsed.type === "files_rewound") {
      if (
        typeof parsed.timestamp === "string" &&
        Array.isArray(parsed.toolUseIds) &&
        parsed.toolUseIds.every((id) => typeof id === "string")
      ) {
        return { type: "files_rewound", timestamp: parsed.timestamp, toolUseIds: parsed.toolUseIds as string[] };
      }
      return null;
    }

    return null;
  } catch {
    return null;
  }
}

function getLastUpdatedAt(entries: TranscriptEntry[], fallback: string): string {
  const latest = [...entries]
    .reverse()
    .find((entry): entry is Extract<TranscriptEntry, { timestamp: string }> => "timestamp" in entry);

  return latest?.timestamp ?? fallback;
}

/**
 * The first user prompt of a session, used as its human-readable label in the
 * `/resume` picker. XML command/skill
 * markers are stripped so a `/foo` invocation shows its text, not raw tags.
 */
/**
 * Context the engine adds to the conversation on its own. Transcripts keep
 * these so a resumed session sees the same context, but they are never the
 * prompt a person typed.
 */
const HIDDEN_PROMPT_PREFIXES = [
  "[session-start]",
  "[plan_mode_attachment]",
  "[plan_mode_exit]",
  "[ultrathink]",
  "[plan-reminder]",
  "[context_update]",
  "[task-notification]",
  "[skill_invocation:",
  "[command_invocation:",
  "[CompactBoundary]",
  "This session is being continued from a previous conversation",
];

function messageText(message: MessageParam): string {
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => (block as { type?: string }).type === "text")
    .map((block) => (block as { text?: string }).text ?? "")
    .join(" ");
}

function isHiddenPromptText(text: string): boolean {
  return !text || HIDDEN_PROMPT_PREFIXES.some((prefix) => text.startsWith(prefix));
}

/**
 * The prompt a person typed in a user message, as they typed it: a skill or
 * command invocation reads `/name args`, and context a UserPromptSubmit hook
 * added is left out. Null for tool results and for context the engine added.
 */
export function visiblePromptText(message: MessageParam): string | null {
  if (message.role !== "user") return null;
  const content = message.content;
  if (Array.isArray(content) && content.some((block) => (block as { type?: string }).type === "tool_result")) {
    return null;
  }
  const text = messageText(message).trimStart();
  if (isHiddenPromptText(text)) return null;
  const name = /<command-name>([^<]*)<\/command-name>/.exec(text)?.[1];
  if (name) {
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1]?.trim();
    return args ? `${name} ${args}` : name;
  }
  return text.replace(/^\[user-context\][\s\S]*?\n\n/, "").trim() || null;
}

function extractFirstPrompt(messages: MessageParam[]): string {
  for (const message of messages) {
    if (message.role !== "user") continue;
    const text = messageText(message).trimStart();
    if (isHiddenPromptText(text)) continue;
    return text
      .replace(/^\[user-context\]\s*/, "")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }
  return "";
}

/** Session ids are generated UUIDs; anything else is rejected before it reaches a path. */
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export function isValidSessionId(sessionId: string): boolean {
  return SESSION_ID_PATTERN.test(sessionId);
}

function assertSessionId(sessionId: string): void {
  if (!isValidSessionId(sessionId)) throw new Error(`Invalid session id: ${JSON.stringify(sessionId)}`);
}

export function createSessionId(): string {
  return crypto.randomUUID();
}

export async function getProjectHash(cwd: string): Promise<string> {
  const info = await getProjectPathInfo(cwd);
  return info.projectKey;
}

export async function getSessionPaths(cwd: string, sessionId: string): Promise<SessionPaths> {
  const info = await getProjectPathInfo(cwd);
  return {
    rootDir: getEasyAgentHome(),
    projectDir: info.projectDir,
    transcriptPath: path.join(info.projectDir, `${sessionId}.jsonl`),
    latestPath: path.join(info.projectDir, "latest"),
  };
}

/**
 * Request records live in `<session-id>.trace.ndjson` next to the transcript.
 * The name must not end in `.jsonl`: versions that list sessions read every
 * `*.jsonl` file as a transcript and fail on any record they do not know.
 */
const TRACE_SUFFIX = ".trace.ndjson";

export async function getTracePath(cwd: string, sessionId: string): Promise<string> {
  assertSessionId(sessionId);
  const { projectDir } = await getSessionPaths(cwd, sessionId);
  return path.join(projectDir, `${sessionId}${TRACE_SUFFIX}`);
}

async function ensureSessionDir(paths: SessionPaths): Promise<void> {
  await ensurePrivateDirectory(paths.projectDir);
}

export async function initSessionStorage(metadata: SessionMetadata): Promise<SessionPaths> {
  const paths = await getSessionPaths(metadata.cwd, metadata.sessionId);
  // Persistence disabled (cleanupPeriodDays:0): return valid paths so the UI
  // keeps working, but never touch disk — no dir, no transcript, no pointer.
  if (!isSessionPersistenceEnabled()) return paths;
  await ensureSessionDir(paths);

  const metaEntry: TranscriptEntry = {
    type: "session_meta",
    sessionId: metadata.sessionId,
    cwd: metadata.cwd,
    startedAt: metadata.startedAt,
    model: metadata.model,
    ...(metadata.harness ? { harness: metadata.harness } : {}),
  };

  await withFileLock(paths.transcriptPath, () =>
    appendPrivateFile(paths.transcriptPath, `${JSON.stringify(metaEntry)}\n`),
  );
  await writePrivateFile(paths.latestPath, `${metadata.sessionId}\n`);
  return paths;
}

/**
 * Bind a saved session to the Agent it now runs with: a metadata record
 * that repeats the first one's fields with the new `harness`.
 */
export async function recordSessionHarness(
  summary: Pick<SessionSummary, "sessionId" | "cwd" | "startedAt" | "model">,
  harness: SessionHarnessRecord,
): Promise<void> {
  await appendTranscriptEntry(summary.cwd, summary.sessionId, {
    type: "session_meta",
    sessionId: summary.sessionId,
    cwd: summary.cwd,
    startedAt: summary.startedAt,
    model: summary.model,
    harness,
  });
}

/** Append an explicit profile selection without rewriting historical messages. */
export async function recordSessionModel(summary: SessionSummary, modelProfile: string): Promise<void> {
  await appendTranscriptEntry(summary.cwd, summary.sessionId, {
    type: "session_meta",
    sessionId: summary.sessionId,
    cwd: summary.cwd,
    startedAt: summary.startedAt,
    model: summary.model,
    modelProfile,
  });
}

/**
 * Persist a file-history snapshot to the transcript. Called by
 * fileHistory.ts whenever a snapshot is created (makeSnapshot) or updated
 * (trackEdit). On `--resume`, restoreSession folds these back into the
 * in-memory FileHistoryState so `/rewind` keeps working. No-op when
 * persistence is disabled (handled by appendTranscriptEntry).
 */
export async function recordFileHistorySnapshot(
  cwd: string,
  sessionId: string,
  snapshot: FileHistorySnapshotRecord,
): Promise<void> {
  await appendTranscriptEntry(cwd, sessionId, {
    type: "file_history_snapshot",
    timestamp: new Date().toISOString(),
    snapshot,
  });
}

/** Keep optional origin metadata outside the provider message, including in rewind snapshots. */
function serializeEntry(entry: TranscriptEntry): string {
  const thinkingOrigin = entry.type === "message" ? savedThinkingOrigin(entry.message) : undefined;
  return JSON.stringify(thinkingOrigin ? { ...entry, thinkingOrigin } : entry);
}

export async function appendTranscriptEntry(cwd: string, sessionId: string, entry: TranscriptEntry): Promise<void> {
  if (!isSessionPersistenceEnabled()) return;
  const paths = await getSessionPaths(cwd, sessionId);
  await ensureSessionDir(paths);
  await withFileLock(paths.transcriptPath, () => appendPrivateFile(paths.transcriptPath, `${serializeEntry(entry)}\n`));
  await writePrivateFile(paths.latestPath, `${sessionId}\n`);
}

async function readTranscriptEntries(filePath: string): Promise<TranscriptEntry[]> {
  return withFileLock(filePath, async () => {
    const handle = await openNoFollow(filePath, constants.O_RDONLY);
    const raw = await handle.readFile("utf-8").finally(() => handle.close());
    const entries: TranscriptEntry[] = [];
    const lines = raw.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]!.trim();
      if (!line) continue;
      const entry = parseJsonLine(line);
      if (!entry) {
        throw new PersistentDataError(filePath, `invalid transcript record at line ${index + 1}`);
      }
      entries.push(entry);
    }
    return entries;
  });
}

export async function getLatestSessionId(cwd: string): Promise<string | null> {
  const { latestPath } = await getSessionPaths(cwd, "placeholder");
  try {
    const value = (await fs.readFile(latestPath, "utf-8")).trim();
    return value || null;
  } catch (error: unknown) {
    const err = error as NodeJS.ErrnoException;
    if (err?.code === "ENOENT") return null;
    throw error;
  }
}

/** A display-only read. Keep these messages out of every model restore and state snapshot. */
export async function readCompactedHistory(cwd: string, sessionId: string) {
  const { transcriptPath } = await getSessionPaths(cwd, sessionId);
  const entries = await readTranscriptEntries(transcriptPath);
  if (sessionMetaOf(entries)?.meta.sessionId !== sessionId)
    throw new Error(`Session ${sessionId} has no matching session metadata.`);
  const segments = compactedHistory(entries);
  return { segments, revertedToolUses: revertedToolUsesIn(entries, segments.flat()) };
}

export async function restoreSession(cwd: string, sessionId?: string): Promise<RestoredSession> {
  const resolvedSessionId = sessionId ?? (await getLatestSessionId(cwd));
  if (!resolvedSessionId) {
    throw new Error("No saved session found for this project.");
  }

  const { transcriptPath } = await getSessionPaths(cwd, resolvedSessionId);
  const entries = await readTranscriptEntries(transcriptPath);
  if (entries.length === 0) {
    throw new Error(`Session ${resolvedSessionId} is empty or unreadable.`);
  }

  const found = sessionMetaOf(entries);
  if (!found) {
    throw new Error(`Session ${resolvedSessionId} is missing session metadata.`);
  }
  const { meta, harness } = found;

  // Find the last compaction marker; only use messages after it
  let startIndex = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]!.type === "compaction") {
      startIndex = i + 1;
      break;
    }
  }
  const messageEntries = entries
    .slice(startIndex)
    .filter((entry): entry is Extract<TranscriptEntry, { type: "message" }> => entry.type === "message");
  const messages = messageEntries.map((entry) => entry.message);

  const latestUsage = [...entries]
    .reverse()
    .find((entry): entry is Extract<TranscriptEntry, { type: "usage" }> => entry.type === "usage");

  // Rebuild the file-history snapshot chain: keep the LAST record per
  // messageId (trackEdit appends updated copies of the most-recent snapshot
  // after makeSnapshot creates it), preserving first-appearance order so the
  // snapshots array stays chronological.
  const fhMap = new Map<string, FileHistorySnapshotRecord>();
  for (const entry of entries) {
    if (entry.type === "file_history_snapshot") {
      fhMap.set(entry.snapshot.messageId, entry.snapshot);
    }
  }

  return {
    summary: {
      sessionId: meta.sessionId,
      cwd: meta.cwd,
      startedAt: meta.startedAt,
      updatedAt: getLastUpdatedAt(entries, meta.startedAt),
      model: meta.model,
      harness: harnessSummaryOf(harness),
      messageCount: messages.length,
      totalUsage: latestUsage?.total ?? createEmptyUsage(),
      firstPrompt: extractFirstPrompt(messages),
      ...(await readTitleAt(transcriptPath.replace(/\.jsonl$/, TITLE_SUFFIX))),
    },
    harness,
    messages,
    messageIds: messageEntries.map((entry) => entry.messageId ?? null),
    fileHistorySnapshots: [...fhMap.values()],
    revertedToolUses: revertedToolUsesIn(entries, messages),
  };
}

/** Ids of the tool calls in `messages` that a recorded files rewind restored, in conversation order. */
function revertedToolUsesIn(entries: readonly TranscriptEntry[], messages: readonly MessageParam[]): string[] {
  const reverted = new Set(entries.flatMap((entry) => (entry.type === "files_rewound" ? entry.toolUseIds : [])));
  if (reverted.size === 0) return [];
  return toolUseIdsOf(messages).filter((id) => reverted.has(id));
}

/** Ids of the tool calls in `messages`, in order. */
export function toolUseIdsOf(messages: readonly MessageParam[]): string[] {
  return messages.flatMap((message) =>
    message.role === "assistant" && Array.isArray(message.content)
      ? message.content.flatMap((block) => (block.type === "tool_use" ? [block.id] : []))
      : [],
  );
}

/**
 * Start a new segment holding `messages`. `messageIds`, aligned with
 * `messages`, keeps the turn each message belongs to, so checkpoints of the
 * kept turns survive resume.
 */
export async function appendCompactionSnapshot(
  cwd: string,
  sessionId: string,
  trigger: "auto" | "manual",
  messages: MessageParam[],
  options: { reason?: "clear" | "rewind"; messageIds?: readonly (string | null)[] } = {},
): Promise<void> {
  if (!isSessionPersistenceEnabled()) return;
  const paths = await getSessionPaths(cwd, sessionId);
  await ensureSessionDir(paths);
  const lines: string[] = [];
  lines.push(
    JSON.stringify({
      type: "compaction",
      timestamp: new Date().toISOString(),
      trigger,
      ...(options.reason ? { reason: options.reason } : {}),
    }),
  );
  messages.forEach((msg, index) => {
    const messageId = options.messageIds?.[index];
    lines.push(
      serializeEntry({
        type: "message",
        timestamp: new Date().toISOString(),
        role: msg.role === "assistant" ? "assistant" : "user",
        message: msg,
        ...(messageId ? { messageId } : {}),
      }),
    );
  });
  await withFileLock(paths.transcriptPath, () => appendPrivateFile(paths.transcriptPath, lines.join("\n") + "\n"));
}

/**
 * Apply the `cleanupPeriodDays` retention policy at startup. Reads the merged
 * setting (default 30), sets the persistence flag, and prunes this project's
 * transcript directory:
 *
 *   - `0`             → persistence OFF. Delete ALL transcripts, request
 *                       records, and the `latest` pointer for this project;
 *                       future writes no-op.
 *   - `N > 0`         → delete `*.jsonl` and request record files whose mtime
 *                       is older than N days.
 *   - unset / invalid → default 30 days.
 *
 * Best-effort: a read/delete failure never blocks startup.
 */
export async function applySessionRetentionPolicy(cwd: string): Promise<{ periodDays: number; enabled: boolean }> {
  let periodDays = DEFAULT_CLEANUP_PERIOD_DAYS;
  try {
    const { readMergedNumberSetting } = await import("../utils/settings.js");
    const configured = await readMergedNumberSetting(cwd, "cleanupPeriodDays");
    if (typeof configured === "number" && Number.isFinite(configured) && configured >= 0) {
      periodDays = Math.floor(configured);
    }
  } catch {
    // keep default
  }

  const enabled = periodDays !== 0;
  configureSessionPersistence(enabled);

  try {
    const { projectDir, latestPath } = await getSessionPaths(cwd, "placeholder");
    let entries: Dirent[];
    try {
      entries = await fs.readdir(projectDir, { withFileTypes: true });
    } catch (error: unknown) {
      const err = error as NodeJS.ErrnoException;
      if (err?.code === "ENOENT") return { periodDays, enabled };
      throw error;
    }

    const cutoffMs = Date.now() - periodDays * 24 * 60 * 60 * 1000;
    const removeSession = async (filePath: string): Promise<void> => {
      await fs.rm(filePath, { force: true }).catch(() => {});
      await fs.rm(filePath.replace(/\.jsonl$/, TITLE_SUFFIX), { force: true }).catch(() => {});
      await fs.rm(filePath.replace(/\.jsonl$/, TRACE_SUFFIX), { force: true }).catch(() => {});
    };
    for (const entry of entries) {
      // A request record file whose transcript is gone (or never written) ages out on its own.
      const isTrace = entry.name.endsWith(TRACE_SUFFIX);
      if (!entry.isFile() || !(entry.name.endsWith(".jsonl") || isTrace)) continue;
      const filePath = path.join(projectDir, entry.name);
      if (isTrace) {
        const stat = await fs.stat(filePath).catch(() => null);
        if (periodDays === 0 || (stat && stat.mtimeMs < cutoffMs))
          await fs.rm(filePath, { force: true }).catch(() => {});
        continue;
      }
      if (periodDays === 0) {
        await removeSession(filePath);
        continue;
      }
      try {
        const stat = await fs.stat(filePath);
        if (stat.mtimeMs < cutoffMs) await removeSession(filePath);
      } catch {
        // skip files we can't stat
      }
    }

    // With persistence off, drop the dangling `latest` pointer too so a stray
    // --resume doesn't try to restore a transcript we just deleted.
    if (periodDays === 0) {
      await fs.rm(latestPath, { force: true }).catch(() => {});
    }
  } catch {
    // best-effort cleanup
  }

  return { periodDays, enabled };
}

export interface ListSessionsOptions {
  limit?: number;
  /** Also list archived sessions. */
  includeArchived?: boolean;
}

/**
 * Saved sessions of a project, most recent first. Archived sessions are left
 * out unless `includeArchived` asks for them.
 */
export async function listProjectSessions(
  cwd: string,
  options: number | ListSessionsOptions = {},
): Promise<SessionSummary[]> {
  const { limit = MAX_SESSIONS, includeArchived = false } = typeof options === "number" ? { limit: options } : options;
  const projectDir = (await getSessionPaths(cwd, "placeholder")).projectDir;
  let entries: Dirent[];

  try {
    entries = await fs.readdir(projectDir, { withFileTypes: true });
  } catch (error: unknown) {
    const err = error as NodeJS.ErrnoException;
    if (err?.code === "ENOENT") return [];
    throw error;
  }

  const sessionFiles = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
    .map((entry) => path.join(projectDir, entry.name));

  const sessions = await Promise.all(
    sessionFiles.map(async (filePath) => {
      const transcriptEntries = await readTranscriptEntries(filePath);
      const found = sessionMetaOf(transcriptEntries);
      if (!found) return null;
      const { meta } = found;

      const messages = transcriptEntries.filter((entry) => entry.type === "message");
      const latestUsage = [...transcriptEntries]
        .reverse()
        .find((entry): entry is Extract<TranscriptEntry, { type: "usage" }> => entry.type === "usage");

      return {
        sessionId: meta.sessionId,
        cwd: meta.cwd,
        startedAt: meta.startedAt,
        updatedAt: getLastUpdatedAt(transcriptEntries, meta.startedAt),
        model: meta.model,
        harness: harnessSummaryOf(found.harness),
        messageCount: messages.length,
        totalUsage: latestUsage?.total ?? createEmptyUsage(),
        firstPrompt: extractFirstPrompt(messages.map((m) => m.message)),
        ...(await readTitleAt(path.join(projectDir, `${meta.sessionId}${TITLE_SUFFIX}`))),
      } satisfies SessionSummary;
    }),
  );

  return sessions
    .filter((session): session is SessionSummary => session !== null && (includeArchived || !session.archived))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, limit);
}

// ─── Titles, archiving, and deletion ─────────────────────────────────────
//
// A session's title and archive flag live next to the transcript in
// `<session-id>.title.json`, outside the JSONL, so earlier versions that
// reject unknown transcript records still read every session. They also
// ignore the extra file when listing. A title without `generated` was given
// by the user.

const TITLE_SUFFIX = ".title.json";
const MAX_TITLE_LENGTH = 200;

interface SessionLabel {
  title?: string;
  titleSource?: TitleSource;
  archived?: boolean;
}

async function readTitleAt(titlePath: string): Promise<SessionLabel> {
  try {
    const parsed = JSON.parse(await fs.readFile(titlePath, "utf-8")) as {
      title?: unknown;
      generated?: unknown;
      archived?: unknown;
    };
    const title = typeof parsed.title === "string" && parsed.title.trim() ? parsed.title : undefined;
    return {
      ...(title ? { title, titleSource: parsed.generated === true ? "generated" : "user" } : {}),
      ...(parsed.archived === true ? { archived: true } : {}),
    };
  } catch {
    // Missing or unreadable: the session has no title and is not archived.
    return {};
  }
}

async function getTitlePath(cwd: string, sessionId: string): Promise<string> {
  assertSessionId(sessionId);
  const { projectDir } = await getSessionPaths(cwd, sessionId);
  return path.join(projectDir, `${sessionId}${TITLE_SUFFIX}`);
}

export async function readSessionTitle(cwd: string, sessionId: string): Promise<string | undefined> {
  return (await readTitleAt(await getTitlePath(cwd, sessionId))).title;
}

/**
 * Change a saved session's label under a lock: `change` gets the current one
 * and returns the next, or `null` to leave the file as it is.
 */
async function updateSessionLabel(
  cwd: string,
  sessionId: string,
  change: (label: SessionLabel) => SessionLabel | null,
): Promise<boolean> {
  const titlePath = await getTitlePath(cwd, sessionId);
  const { transcriptPath, projectDir } = await getSessionPaths(cwd, sessionId);
  await fs.access(transcriptPath);
  return withFileLock(titlePath, async () => {
    const next = change(await readTitleAt(titlePath));
    if (!next) return false;
    const record = {
      ...(next.title ? { title: next.title } : {}),
      ...(next.title && next.titleSource === "generated" ? { generated: true } : {}),
      ...(next.archived ? { archived: true } : {}),
    };
    if (Object.keys(record).length === 0) await fs.rm(titlePath, { force: true });
    else {
      await ensurePrivateDirectory(projectDir);
      await writePrivateFile(titlePath, `${JSON.stringify(record)}\n`);
    }
    return true;
  });
}

/** Set or, with an empty title, clear the title of a saved session. */
export async function writeSessionTitle(cwd: string, sessionId: string, title: string): Promise<void> {
  const trimmed = title.trim().slice(0, MAX_TITLE_LENGTH);
  await updateSessionLabel(cwd, sessionId, (label) => ({
    ...label,
    title: trimmed || undefined,
    titleSource: trimmed ? "user" : undefined,
  }));
}

/**
 * Give a saved session a title the model generated, unless it has a title
 * already. Returns whether it was written.
 */
export async function writeGeneratedSessionTitle(cwd: string, sessionId: string, title: string): Promise<boolean> {
  const trimmed = title.trim().slice(0, MAX_TITLE_LENGTH);
  if (!trimmed) return false;
  return updateSessionLabel(cwd, sessionId, (label) =>
    label.title ? null : { ...label, title: trimmed, titleSource: "generated" },
  );
}

/** Archive a saved session, or bring it back. */
export async function writeSessionArchived(cwd: string, sessionId: string, archived: boolean): Promise<void> {
  await updateSessionLabel(cwd, sessionId, (label) => ({ ...label, archived }));
}

/**
 * Remove a saved session's transcript and title. When `latest` pointed at it,
 * the pointer moves to the most recently updated remaining session, or is
 * removed when none is left.
 */
export async function deleteSessionTranscript(cwd: string, sessionId: string): Promise<void> {
  const titlePath = await getTitlePath(cwd, sessionId);
  const { transcriptPath, latestPath } = await getSessionPaths(cwd, sessionId);
  await fs.access(transcriptPath);
  await withFileLock(transcriptPath, () => fs.rm(transcriptPath, { force: true }));
  await fs.rm(titlePath, { force: true });
  await fs.rm(await getTracePath(cwd, sessionId), { force: true });
  if ((await getLatestSessionId(cwd)) !== sessionId) return;
  const [next] = await listProjectSessions(cwd, 1);
  if (next) await writePrivateFile(latestPath, `${next.sessionId}\n`);
  else await fs.rm(latestPath, { force: true });
}
