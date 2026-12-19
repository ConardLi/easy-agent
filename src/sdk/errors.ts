/** Errors raised by the session SDK. `code` is stable; messages are for humans. */

export type AgentSdkErrorCode =
  /** A turn is already running in this session. */
  | "busy"
  /** The session was closed. */
  | "closed"
  /** `/resume` moved the conversation to another session object. */
  | "replaced"
  /** Loading permission settings failed while opening a session. */
  | "permission_settings"
  /** Restoring a saved session failed. */
  | "session_restore"
  /** Creating the transcript of a new session failed. */
  | "session_storage"
  /**
   * No longer thrown: a process may run several runtimes at once. Kept so
   * code that checks for it still compiles.
   */
  | "runtime_active"
  /** The session is already open in this runtime. */
  | "already_open"
  /** No saved session has this id. */
  | "not_found"
  /** An argument is malformed, such as a session id that is not one. */
  | "invalid_argument"
  /** A model provider request failed (listing models, for example). */
  | "provider"
  /** The call needs project configuration, which an untrusted workspace ignores. */
  | "untrusted"
  /** A plugin or marketplace operation failed: not found, invalid, changed since the preview, or not confirmed. */
  | "plugin"
  /** The selected Agent does not resolve: unknown name, invalid spec, or a broken `extends` chain. */
  | "harness"
  /** A tool definition is invalid, or a tool given to the runtime has a name another tool already has. */
  | "tool"
  /** A prompt section or context source definition is invalid, or the runtime cannot place it. */
  | "prompt"
  /** A compaction strategy definition is invalid, or the runtime was given a value that is not one. */
  | "compaction"
  /** A permission step definition is invalid, or the runtime's permission steps conflict. */
  | "permission_step"
  /** A hook definition is invalid, or two hooks given to the runtime share an id. */
  | "hook"
  /** The call was cancelled through its `signal`. */
  | "aborted"
  /** A session's record file cannot be read as that session's: unreadable, not a regular file, or another session's. */
  | "trace";

export class AgentSdkError extends Error {
  readonly code: AgentSdkErrorCode;

  constructor(code: AgentSdkErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "AgentSdkError";
    this.code = code;
  }
}

export function isAgentSdkError(error: unknown, code?: AgentSdkErrorCode): error is AgentSdkError {
  return error instanceof AgentSdkError && (code === undefined || error.code === code);
}
