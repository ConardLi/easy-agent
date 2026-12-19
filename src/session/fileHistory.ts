/**
 * File history & checkpointing — per-edit backups bound to user turns.
 *
 * Model (two-phase, turn-bound):
 *   - `fileHistoryMakeSnapshot(messageId)` fires at the START of each user
 *     turn. It creates a new snapshot bound to that turn's messageId, backing
 *     up every currently-tracked file (creating a new version only when the
 *     file changed since its last backup). The snapshot therefore captures the
 *     filesystem state *before* this turn's edits.
 *   - `fileHistoryTrackEdit(filePath, messageId)` fires BEFORE each Edit/Write.
 *     It backs up the file's pre-edit content (version 1) and attaches it to
 *     the most-recent snapshot, so a later rewind to that turn restores the
 *     original content.
 *   - `fileHistoryRewind(messageId)` writes/deletes tracked files on disk to
 *     match a target snapshot.
 *
 * Backups are full file copies stored under
 *   ~/.easy-agent/file-history/{sessionId}/{pathHash}@v{N}
 * Snapshot metadata is held in-process per session scope (see
 * state/sessionScope.ts) and also persisted to the transcript for resume.
 *
 * All IO is best-effort: a backup/restore failure is swallowed so file history
 * can never break the agent loop.
 */

import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { copyFile, type FileHandle, link, readdir, readFile, rm, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import { diffLines } from "diff";
import { getEasyAgentHome } from "../utils/paths.js";
import { ensurePrivateDirectory } from "../utils/privateData.js";
import { atomicWriteFileFromHandle } from "../utils/atomicFile.js";
import { harnessSetting, harnessSettingFor } from "../harness/active.js";
import { readMergedNumberSetting } from "../utils/settings.js";
import {
  readWorkspaceFile,
  removeWorkspaceFile,
  resolveWorkspacePathForWrite,
  withValidatedWorkspaceFile,
  withValidatedWorkspacePath,
  writeWorkspaceFileFromHandle,
} from "../tools/pathUtils.js";
import { DEFAULT_CLEANUP_PERIOD_DAYS, recordFileHistorySnapshot, type FileHistorySnapshotRecord } from "./storage.js";
import { defineSessionState } from "../state/sessionScope.js";
import { openNoFollow } from "../utils/noFollowOpen.js";

/** null backupFileName means "the file did not exist in this version". */
export type BackupFileName = string | null;

export interface FileHistoryBackup {
  backupFileName: BackupFileName;
  version: number;
  backupTime: string;
}

export interface FileHistorySnapshot {
  /** The user-turn id this snapshot binds to. */
  messageId: string;
  /** Map of tracking path → backup for this version. */
  trackedFileBackups: Record<string, FileHistoryBackup>;
  timestamp: string;
}

export interface FileHistoryState {
  snapshots: FileHistorySnapshot[];
  trackedFiles: Set<string>;
  /** Monotonic counter; increments on every snapshot even after eviction. */
  snapshotSequence: number;
}

export interface DiffStats {
  filesChanged: string[];
  insertions: number;
  deletions: number;
}

const MAX_SNAPSHOTS = 100;

// ─── session-scoped state ────────────────────────────────────────────────

interface FileHistoryBinding {
  enabled: boolean;
  /** Session whose backup directory and transcript receive the snapshots. */
  sessionId: string;
  /** Workspace root used for path validation and path shortening. */
  cwd: string;
  state: FileHistoryState;
}

const binding = defineSessionState<FileHistoryBinding>("fileHistory", () => ({
  enabled: true,
  sessionId: "default",
  cwd: process.cwd(),
  state: emptyState(),
}));

function emptyState(): FileHistoryState {
  return { snapshots: [], trackedFiles: new Set(), snapshotSequence: 0 };
}

/**
 * Read the Agent's `session.checkpoints` setting (default on) and bind the
 * session id + cwd used for backup paths / path shortening. Called when a
 * session opens or switches. An explicit `checkpointingEnabled: false`, the
 * `EASY_AGENT_DISABLE_CHECKPOINTING` env var, or `enabled: false` disables
 * the whole feature for the session.
 */
export async function configureFileHistory(
  projectCwd: string,
  currentSessionId: string,
  options: { enabled?: boolean } = {},
): Promise<void> {
  const current = binding();
  current.cwd = projectCwd;
  current.sessionId = currentSessionId;
  current.state = emptyState();
  // A session that keeps nothing on disk (headless runs) takes no
  // checkpoints: no backups, and no snapshot records in any transcript.
  if (options.enabled === false) {
    current.enabled = false;
    return;
  }
  // Unreadable settings leave the environment and the built-in default.
  current.enabled = await harnessSettingFor<boolean>(projectCwd, "session.checkpoints", { current: true }).catch(() =>
    harnessSetting<boolean>("session.checkpoints"),
  );
}

export function fileHistoryEnabled(): boolean {
  return binding().enabled;
}

/**
 * Prune stale backup directories under ~/.easy-agent/file-history. Each
 * *session* directory is removed
 * wholesale once its mtime is older than the retention cutoff. Retention reuses
 * the same `cleanupPeriodDays` setting as transcripts (default 30); a value of
 * `0` (persistence disabled) prunes everything. Best-effort and run at startup.
 */
export async function cleanupOldFileHistoryBackups(cwd: string): Promise<void> {
  let periodDays = DEFAULT_CLEANUP_PERIOD_DAYS;
  try {
    const configured = await readMergedNumberSetting(cwd, "cleanupPeriodDays");
    if (typeof configured === "number" && Number.isFinite(configured) && configured >= 0) {
      periodDays = Math.floor(configured);
    }
  } catch {
    // keep default
  }

  const root = join(getEasyAgentHome(), "file-history");
  let dirents;
  try {
    dirents = await readdir(root, { withFileTypes: true });
  } catch (e) {
    if (isENOENT(e)) return;
    return;
  }

  const cutoffMs = Date.now() - periodDays * 24 * 60 * 60 * 1000;
  await Promise.all(
    dirents
      .filter((d) => d.isDirectory())
      .map(async (d) => {
        const sessionDir = join(root, d.name);
        try {
          // periodDays === 0 → cutoff is "now", so every dir prunes.
          const stats = await stat(sessionDir);
          if (stats.mtimeMs < cutoffMs) {
            await rm(sessionDir, { recursive: true, force: true });
          }
        } catch {
          // best-effort per directory
        }
      }),
  );
}

export function getFileHistoryState(): FileHistoryState {
  return binding().state;
}

/** Test/init hook: replace the in-memory state wholesale (e.g. on resume). */
export function setFileHistoryState(next: FileHistoryState): void {
  binding().state = next;
}

/**
 * Rebuild the in-memory state from snapshots persisted to the transcript
 * (returned by storage.restoreSession). Called on `--resume` after
 * configureFileHistory so `/rewind` can target turns from the prior run.
 * Since easy-agent reuses the session id on resume, the backup files already
 * live under the right directory — no migration needed.
 */
export function restoreFileHistorySnapshots(records: FileHistorySnapshotRecord[]): void {
  const current = binding();
  if (!current.enabled || records.length === 0) return;
  const trackedFiles = new Set<string>();
  const snapshots: FileHistorySnapshot[] = records.map((rec) => {
    for (const key of Object.keys(rec.trackedFileBackups)) {
      trackedFiles.add(key);
    }
    return {
      messageId: rec.messageId,
      trackedFileBackups: rec.trackedFileBackups,
      timestamp: rec.timestamp,
    };
  });
  current.state = { snapshots, trackedFiles, snapshotSequence: snapshots.length };
}

// ─── Track an edit (backup pre-edit content) ──────────────────────────────

/** Tools whose edits are backed up before they run, so a rewind can restore them. */
export const FILE_HISTORY_TOOLS: ReadonlySet<string> = new Set(["Write", "Edit", "MultiEdit"]);

/**
 * Back up `filePath`'s current content before it is edited/created, attaching
 * the backup to the most-recent snapshot. No-op if the file is already tracked
 * in that snapshot (so repeat edits in the same turn never clobber v1).
 */
export async function fileHistoryTrackEdit(filePath: string, messageId: string): Promise<void> {
  if (!binding().enabled) return;

  let checkedPath: string;
  try {
    checkedPath = (await resolveWorkspacePathForWrite(filePath, binding().cwd)).requestedPath;
  } catch {
    return;
  }
  const trackingPath = maybeShortenFilePath(checkedPath);

  // Ensure there's a snapshot to attach to. In normal operation makeSnapshot
  // fires at turn start, but track-before-snapshot must not silently drop the
  // backup, so open an empty snapshot for this turn if none exists.
  if (binding().state.snapshots.length === 0) {
    binding().state.snapshots.push({
      messageId,
      trackedFileBackups: {},
      timestamp: new Date().toISOString(),
    });
    binding().state.snapshotSequence += 1;
  }

  const mostRecent = binding().state.snapshots[binding().state.snapshots.length - 1]!;
  if (mostRecent.trackedFileBackups[trackingPath]) {
    // Already tracked this turn; the next makeSnapshot re-checks for changes.
    return;
  }

  let backup: FileHistoryBackup;
  try {
    backup = await createBackup(checkedPath, 1);
  } catch {
    return;
  }

  binding().state.trackedFiles.add(trackingPath);
  mostRecent.trackedFileBackups[trackingPath] = backup;

  // Persist the updated snapshot so /rewind survives --resume.
  await recordFileHistorySnapshot(binding().cwd, binding().sessionId, mostRecent).catch(() => {});
}

// ─── Make a turn snapshot ─────────────────────────────────────────────────

/**
 * Create a snapshot bound to `messageId`, backing up every tracked file
 * (reusing the latest backup when the file is unchanged). Pushes the snapshot
 * and evicts the oldest once past MAX_SNAPSHOTS.
 */
export async function fileHistoryMakeSnapshot(messageId: string): Promise<void> {
  if (!binding().enabled) return;

  const trackedFileBackups: Record<string, FileHistoryBackup> = {};
  const mostRecentSnapshot = binding().state.snapshots[binding().state.snapshots.length - 1];

  await Promise.all(
    Array.from(binding().state.trackedFiles, async (trackingPath) => {
      try {
        const filePath = maybeExpandFilePath(trackingPath);
        const latestBackup = mostRecentSnapshot?.trackedFileBackups[trackingPath];
        const nextVersion = latestBackup ? latestBackup.version + 1 : 1;

        let fileStats: Stats | undefined;
        try {
          const resolution = await resolveWorkspacePathForWrite(filePath, binding().cwd);
          if (resolution.exists) {
            fileStats = await withValidatedWorkspacePath(
              filePath,
              binding().cwd,
              async (_resolvedPath, stats) => stats,
            );
          }
        } catch (e) {
          if (!isENOENT(e)) throw e;
        }

        if (!fileStats) {
          trackedFileBackups[trackingPath] = {
            backupFileName: null,
            version: nextVersion,
            backupTime: new Date().toISOString(),
          };
          return;
        }

        if (
          latestBackup &&
          latestBackup.backupFileName !== null &&
          !(await checkOriginFileChanged(filePath, latestBackup.backupFileName, fileStats))
        ) {
          trackedFileBackups[trackingPath] = latestBackup;
          return;
        }

        trackedFileBackups[trackingPath] = await createBackup(filePath, nextVersion);
      } catch {
        // best-effort per file
      }
    }),
  );

  const newSnapshot: FileHistorySnapshot = {
    messageId,
    trackedFileBackups,
    timestamp: new Date().toISOString(),
  };
  binding().state.snapshots.push(newSnapshot);
  if (binding().state.snapshots.length > MAX_SNAPSHOTS) {
    binding().state.snapshots = binding().state.snapshots.slice(-MAX_SNAPSHOTS);
  }
  binding().state.snapshotSequence += 1;

  // Persist the new snapshot so /rewind survives --resume.
  await recordFileHistorySnapshot(binding().cwd, binding().sessionId, newSnapshot).catch(() => {});
}

// ─── Rewind / diff ────────────────────────────────────────────────────────

/**
 * Resolve a target snapshot by going back `offset` turns (1 = the most recent
 * snapshot). Returns undefined if there aren't that many snapshots.
 */
export function getSnapshotByOffset(offset: number): FileHistorySnapshot | undefined {
  if (offset < 1) return undefined;
  return binding().state.snapshots[binding().state.snapshots.length - offset];
}

export function getSnapshotById(messageId: string): FileHistorySnapshot | undefined {
  return [...binding().state.snapshots].reverse().find((s) => s.messageId === messageId);
}

export function snapshotCount(): number {
  return binding().state.snapshots.length;
}

/** The oldest snapshot still kept: the files before the first tracked edit, as far back as history goes. */
export function getFirstSnapshot(): FileHistorySnapshot | undefined {
  return binding().state.snapshots[0];
}

const BACKUP_NAME = /^[0-9a-f]{16}@v\d+$/;

/**
 * Give another session the snapshots in `records` and the backups they refer
 * to, so a forked conversation can still restore files to its earlier turns.
 * Backups are hard-linked where possible and copied otherwise; the snapshot
 * records go into the target session's transcript.
 */
export async function copyFileHistory(
  cwd: string,
  fromSessionId: string,
  toSessionId: string,
  records: readonly FileHistorySnapshotRecord[],
): Promise<void> {
  if (records.length === 0) return;
  const root = join(getEasyAgentHome(), "file-history");
  const names = new Set<string>();
  for (const record of records) {
    for (const backup of Object.values(record.trackedFileBackups)) {
      if (backup.backupFileName && BACKUP_NAME.test(backup.backupFileName)) names.add(backup.backupFileName);
    }
  }
  if (names.size > 0) {
    await ensurePrivateDirectory(join(root, toSessionId));
    for (const name of names) {
      const source = join(root, fromSessionId, name);
      const target = join(root, toSessionId, name);
      try {
        await link(source, target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "EEXIST") continue;
        await copyFile(source, target).catch(() => {});
      }
    }
  }
  for (const record of records) {
    await recordFileHistorySnapshot(cwd, toSessionId, record);
  }
}

/**
 * Restore the filesystem to a target snapshot. Returns the list of files that
 * were actually changed on disk (expanded absolute paths). With `only`, a set
 * of absolute paths, the other tracked files stay as they are.
 */
export async function fileHistoryRewind(messageId: string, only?: ReadonlySet<string>): Promise<string[]> {
  if (!binding().enabled) return [];
  const target = getSnapshotById(messageId);
  if (!target) {
    throw new Error("The selected snapshot was not found");
  }
  return applySnapshot(target, only);
}

/** Tracked files, as stored, limited to the absolute paths in `only` when given. */
function trackedFilesWithin(only?: ReadonlySet<string>): string[] {
  const tracked = Array.from(binding().state.trackedFiles);
  return only ? tracked.filter((trackingPath) => only.has(maybeExpandFilePath(trackingPath))) : tracked;
}

/**
 * Compute the diff stats (files changed + inserted/deleted lines) that
 * rewinding to `messageId` would produce — used for the `/rewind` preview.
 * `only` limits it to those absolute paths, as for {@link fileHistoryRewind}.
 */
export async function fileHistoryGetDiffStats(messageId: string, only?: ReadonlySet<string>): Promise<DiffStats> {
  const empty: DiffStats = { filesChanged: [], insertions: 0, deletions: 0 };
  if (!binding().enabled) return empty;
  const target = getSnapshotById(messageId);
  if (!target) return empty;

  const results = await Promise.all(
    trackedFilesWithin(only).map(async (trackingPath) => {
      try {
        const filePath = maybeExpandFilePath(trackingPath);
        const targetBackup = target.trackedFileBackups[trackingPath];
        const backupFileName: BackupFileName | undefined = targetBackup
          ? targetBackup.backupFileName
          : getBackupFileNameFirstVersion(trackingPath);
        if (backupFileName === undefined) return null;

        const stats = await computeDiffStatsForFile(filePath, backupFileName === null ? undefined : backupFileName);
        if (stats.insertions || stats.deletions) {
          return { filePath, stats };
        }
        return null;
      } catch {
        return null;
      }
    }),
  );

  const out: DiffStats = { filesChanged: [], insertions: 0, deletions: 0 };
  for (const r of results) {
    if (!r) continue;
    out.filesChanged.push(r.filePath);
    out.insertions += r.stats.insertions;
    out.deletions += r.stats.deletions;
  }
  return out;
}

async function applySnapshot(target: FileHistorySnapshot, only?: ReadonlySet<string>): Promise<string[]> {
  const filesChanged: string[] = [];
  for (const trackingPath of trackedFilesWithin(only)) {
    try {
      const filePath = maybeExpandFilePath(trackingPath);
      const targetBackup = target.trackedFileBackups[trackingPath];
      const backupFileName: BackupFileName | undefined = targetBackup
        ? targetBackup.backupFileName
        : getBackupFileNameFirstVersion(trackingPath);

      if (backupFileName === undefined) continue;

      if (backupFileName === null) {
        try {
          if (await removeWorkspaceFile(filePath, binding().cwd)) {
            filesChanged.push(filePath);
          }
        } catch (e) {
          if (!isENOENT(e)) throw e;
        }
        continue;
      }

      if (await checkOriginFileChanged(filePath, backupFileName)) {
        await restoreBackup(filePath, backupFileName);
        filesChanged.push(filePath);
      }
    } catch {
      // best-effort per file
    }
  }
  return filesChanged;
}

// ─── backup helpers ───────────────────────────────────────────────────────

function getBackupFileName(filePath: string, version: number): string {
  const hash = createHash("sha256").update(filePath).digest("hex").slice(0, 16);
  return `${hash}@v${version}`;
}

function resolveBackupPath(backupFileName: string): string {
  return join(getEasyAgentHome(), "file-history", binding().sessionId, backupFileName);
}

async function createBackup(filePath: string | null, version: number): Promise<FileHistoryBackup> {
  const backupTime = new Date().toISOString();
  if (filePath === null) {
    return { backupFileName: null, version, backupTime };
  }

  const backupFileName = getBackupFileName(filePath, version);
  const backupPath = resolveBackupPath(backupFileName);

  try {
    await withValidatedWorkspaceFile(filePath, binding().cwd, async (sourceHandle, _resolution, sourceStats) => {
      await writeBackupFile(backupPath, sourceHandle, sourceStats.mode);
    });
  } catch (e) {
    if (isENOENT(e)) return { backupFileName: null, version, backupTime };
    throw e;
  }

  return { backupFileName, version, backupTime };
}

async function restoreBackup(filePath: string, backupFileName: string): Promise<void> {
  const backupPath = resolveBackupPath(backupFileName);
  try {
    await withBackupFile(backupPath, async (backupHandle, backupStats) => {
      await writeWorkspaceFileFromHandle(filePath, binding().cwd, backupHandle, {
        mode: backupStats.mode,
      });
    });
  } catch (e) {
    if (isENOENT(e)) return;
    throw e;
  }
}

async function writeBackupFile(filePath: string, sourceHandle: FileHandle, mode: number): Promise<void> {
  await ensurePrivateDirectory(dirname(filePath));
  await atomicWriteFileFromHandle(filePath, sourceHandle, { mode });
}

async function withBackupFile<T>(
  filePath: string,
  operation: (handle: FileHandle, stats: Stats) => Promise<T>,
): Promise<T> {
  const handle = await openNoFollow(filePath, constants.O_RDONLY);
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) throw new Error(`Backup path is not a regular file: ${filePath}`);
    return await operation(handle, stats);
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * Earliest (v1) backup name for a file — used when rewinding to a snapshot
 * that predates the file being tracked. Returns null if the file did not exist
 * in v1, or undefined when no v1 can be found at all.
 */
function getBackupFileNameFirstVersion(trackingPath: string): BackupFileName | undefined {
  for (const snapshot of binding().state.snapshots) {
    const backup = snapshot.trackedFileBackups[trackingPath];
    if (backup !== undefined && backup.version === 1) {
      return backup.backupFileName;
    }
  }
  return undefined;
}

// ─── change detection ───────────────────────────────────────────────────

export async function checkOriginFileChanged(
  originalFile: string,
  backupFileName: string,
  originalStatsHint?: Stats,
): Promise<boolean> {
  const backupPath = resolveBackupPath(backupFileName);

  let originalStats: Stats | null = originalStatsHint ?? null;
  if (!originalStats) {
    try {
      originalStats = await withValidatedWorkspacePath(
        originalFile,
        binding().cwd,
        async (_resolvedPath, stats) => stats,
      );
    } catch (e) {
      if (!isENOENT(e)) return true;
    }
  }

  let backupStats: Stats | null = null;
  try {
    backupStats = await withBackupFile(backupPath, async (_handle, stats) => stats);
  } catch (e) {
    if (!isENOENT(e)) return true;
  }

  if ((originalStats === null) !== (backupStats === null)) return true;
  if (originalStats === null || backupStats === null) return false;
  if (originalStats.mode !== backupStats.mode || originalStats.size !== backupStats.size) {
    return true;
  }
  if (originalStats.mtimeMs < backupStats.mtimeMs) return false;

  try {
    return await withValidatedWorkspaceFile(
      originalFile,
      binding().cwd,
      async (originalHandle, _resolution, currentOriginalStats) =>
        withBackupFile(backupPath, async (backupHandle, currentBackupStats) => {
          if (
            currentOriginalStats.mode !== currentBackupStats.mode ||
            currentOriginalStats.size !== currentBackupStats.size
          ) {
            return true;
          }
          return !(await fileHandlesEqual(originalHandle, backupHandle, currentOriginalStats.size));
        }),
    );
  } catch {
    return true;
  }
}

async function fileHandlesEqual(left: FileHandle, right: FileHandle, size: number): Promise<boolean> {
  const leftBuffer = Buffer.allocUnsafe(64 * 1024);
  const rightBuffer = Buffer.allocUnsafe(64 * 1024);
  let offset = 0;
  while (offset < size) {
    const length = Math.min(leftBuffer.length, size - offset);
    const [leftRead, rightRead] = await Promise.all([
      left.read(leftBuffer, 0, length, offset),
      right.read(rightBuffer, 0, length, offset),
    ]);
    if (leftRead.bytesRead !== rightRead.bytesRead) return false;
    if (!leftBuffer.subarray(0, leftRead.bytesRead).equals(rightBuffer.subarray(0, rightRead.bytesRead))) {
      return false;
    }
    if (leftRead.bytesRead === 0) return offset === size;
    offset += leftRead.bytesRead;
  }
  return true;
}

async function computeDiffStatsForFile(
  originalFile: string,
  backupFileName?: string,
): Promise<{ insertions: number; deletions: number }> {
  let insertions = 0;
  let deletions = 0;
  try {
    const backupPath = backupFileName ? resolveBackupPath(backupFileName) : undefined;
    const [originalContent, backupContent] = await Promise.all([
      readWorkspaceFile(originalFile, binding().cwd).then(
        (file) => file.data.toString("utf8"),
        () => null,
      ),
      backupPath ? readFileOrNull(backupPath) : Promise.resolve(null),
    ]);
    if (originalContent === null && backupContent === null) {
      return { insertions, deletions };
    }
    const changes = diffLines(originalContent ?? "", backupContent ?? "");
    for (const c of changes) {
      if (c.added) insertions += c.count ?? 0;
      if (c.removed) deletions += c.count ?? 0;
    }
  } catch {
    // best-effort
  }
  return { insertions, deletions };
}

async function readFileOrNull(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf-8");
  } catch {
    return null;
  }
}

// ─── path normalization ───────────────────────────────────────────────────

/** Store tracked files relative to cwd when possible (smaller transcript). */
function maybeShortenFilePath(filePath: string): string {
  if (!isAbsolute(filePath)) return filePath;
  const relativePath = relative(binding().cwd, filePath);
  if (relativePath === "" || (!relativePath.startsWith("..") && !isAbsolute(relativePath))) {
    return relativePath;
  }
  return filePath;
}

function maybeExpandFilePath(filePath: string): string {
  if (isAbsolute(filePath)) return filePath;
  return join(binding().cwd, filePath);
}

function isENOENT(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}
