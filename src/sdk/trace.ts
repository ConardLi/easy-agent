/**
 * Reading a session's records through the SDK: query checks and errors.
 */

import { normalizeTraceQuery, type NormalizedTraceQuery, TraceReadError } from "../trace/traceReader.js";
import type { TraceQuery } from "../trace/traceView.js";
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
