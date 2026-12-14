/**
 * Reading a session's records through the SDK: query checks, errors, and
 * the read of a saved session's record file.
 */

import * as fs from "node:fs/promises";
import { getSessionPaths, getTracePath } from "../session/storage.js";
import { flushRequestTraces } from "../trace/traceStore.js";
import { normalizeTraceQuery, type NormalizedTraceQuery, readTraceFile, TraceReadError } from "../trace/traceReader.js";
import type { TracePage, TraceQuery } from "../trace/traceView.js";
import { AgentSdkError } from "./errors.js";

/** Check a query; an invalid one fails with `invalid_argument`. */
export function traceQueryOf(query: TraceQuery | undefined): NormalizedTraceQuery {
  try {
    return normalizeTraceQuery(query);
  } catch (error) {
    throw asSdkError(error);
  }
}

/** Run a read, reporting its failures with stable codes. */
export async function readingTrace<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    throw asSdkError(error);
  }
}

function asSdkError(error: unknown): unknown {
  if (error instanceof AgentSdkError) return error;
  if (error instanceof TraceReadError) return new AgentSdkError(error.code, error.message, { cause: error });
  if (error instanceof Error && error.message.startsWith("Invalid session id")) {
    return new AgentSdkError("invalid_argument", error.message, { cause: error });
  }
  return new AgentSdkError(
    "trace",
    `The session's records cannot be read: ${(error as Error)?.message ?? String(error)}`,
    {
      cause: error,
    },
  );
}

/**
 * A saved session's records, read from its record file. Fails with
 * `not_found` when the workspace has neither a record file nor a transcript
 * for the session. Reads only; nothing is written or removed.
 */
export function readSavedTrace(cwd: string, sessionId: string, query: NormalizedTraceQuery): Promise<TracePage> {
  return readingTrace(async () => {
    await flushRequestTraces();
    const page = await readTraceFile(await getTracePath(cwd, sessionId), sessionId, query);
    if (page.missing) {
      const { transcriptPath } = await getSessionPaths(cwd, sessionId);
      const saved = await fs.stat(transcriptPath).then(
        () => true,
        () => false,
      );
      if (!saved) throw new AgentSdkError("not_found", `No saved session ${sessionId} in this workspace.`);
    }
    return { sessionId, source: "file", ...page };
  });
}
