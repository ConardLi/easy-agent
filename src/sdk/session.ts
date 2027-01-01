/**
 * AgentSession — the handle frontends use to drive one conversation.
 *
 * A handle's `id` never changes. When `/resume <id>` moves the conversation
 * to another saved session, the runtime hands out a new handle for the new id
 * and this one emits `session_replaced`; existing subscriptions keep
 * receiving events, while calls on the old handle fail with `replaced`.
 */

import type { PermissionsViewData, PluginMutation, PluginViewData } from "../core/queryEngine.js";
import type { SettingSource } from "../config/sources.js";
import type { PluginInstallPreview } from "../plugins/install.js";
import { runInSessionScope } from "../state/sessionScope.js";
import type { TraceEvent, TracePage, TraceQuery } from "../trace/traceView.js";
import { AgentSdkError } from "./errors.js";
import { readingTrace, traceQueryOf } from "./trace.js";
import type { SessionController } from "./session/controller.js";
import type {
  EffortLevel,
  InteractionResponse,
  InterruptOutcome,
  PermissionMode,
  RespondOutcome,
  RewindOptions,
  RewindResult,
  SendOptions,
  SessionCheckpoint,
  SessionContext,
  SessionEvent,
  SessionEventListener,
  SessionHarnessCheck,
  SessionState,
  SessionProgress,
  ControlReply,
  ShellResult,
  ThinkingSetting,
  TurnResult,
  InsertResult,
} from "./types.js";

const controllers = new WeakMap<AgentSession, SessionController>();

/**
 * @internal Run `fn` inside the session's scope, as tools of that session do.
 * Not part of the public SDK surface; used by tests that prepare
 * session-scoped state such as the plan file.
 */
export function runInScopeOf<T>(session: AgentSession, fn: () => T): T {
  const controller = controllers.get(session);
  if (!controller) throw new TypeError("Not an AgentSession.");
  return runInSessionScope(controller.scope, fn);
}

/** @internal Re-read permission settings in an open session after a settings write. */
export function reloadSettingsOf(session: AgentSession): Promise<void> {
  const controller = controllers.get(session);
  return controller && !controller.closed ? controller.reloadSettings() : Promise.resolve();
}

export class AgentSession {
  readonly id: string;
  /**
   * Experimental. For a session opened with `resumeSession()`: the Agent it
   * last ran with compared with the one it runs with now. Null for a new
   * session and for one `/resume` switched to (that command reports it).
   */
  readonly harnessCheck: SessionHarnessCheck | null;
  readonly #controller: SessionController;
  #replacedBy: string | null = null;

  /** @internal Created by AgentRuntime. */
  constructor(id: string, controller: SessionController, harnessCheck: SessionHarnessCheck | null = null) {
    this.id = id;
    this.harnessCheck = harnessCheck;
    this.#controller = controller;
    controllers.set(this, controller);
  }

  get cwd(): string {
    return this.#controller.cwd;
  }

  /** Id of the session that replaced this one, if `/resume` switched away. */
  get replacedBy(): string | null {
    return this.#replacedBy;
  }

  get closed(): boolean {
    return this.#controller.closed;
  }

  getState(): SessionState {
    return this.#controller.getState();
  }

  /**
   * Run one turn. Plain text goes to the model; `/command` input runs a local
   * command, a skill, or a user command. Resolves when the turn and any
   * follow-up turns it triggered have finished.
   */
  async send(input: string, options?: SendOptions): Promise<TurnResult> {
    return this.#active().send(input, options);
  }

  /**
   * Add input to the running turn. It joins the conversation before the
   * turn's next model request, after the results of the tools running now;
   * a model that has just finished gets another request in the same turn.
   * When the turn makes no further request, or none is running, the input
   * runs as the next turn. Resolves once it joined the turn, or with that
   * turn's result.
   */
  async insert(input: string, options?: Omit<SendOptions, "timeoutMs">): Promise<InsertResult> {
    return this.#active().insert(input, options);
  }

  /** Read a local snapshot without a model request. */
  getProgress(): SessionProgress {
    return this.#active().getProgress();
  }

  /** Stop starting more calls. In-flight operations may still complete. */
  pause(): SessionProgress {
    return this.#active().pause();
  }

  /** Release paused calls from their existing execution point. */
  resume(): SessionProgress {
    return this.#active().resume();
  }

  /** Cancel work in this session, including queued input and owned background agents. */
  cancel(): SessionProgress {
    return this.#active().cancel();
  }

  /** Recognize a standalone task control. Null means the input is ordinary text. */
  control(input: string, turnId?: string): ControlReply | null {
    return this.#active().control(input, turnId);
  }

  /** Resolves once no turn is running; pair with `send()` to queue input. */
  waitForIdle(): Promise<void> {
    return this.#controller.waitForIdle();
  }

  /**
   * Deny the pending permission request, cancel the pending question, or
   * abort the running turn, in that order of precedence.
   */
  interrupt(): InterruptOutcome {
    return this.#active().interrupt();
  }

  respond(requestId: string, response: InteractionResponse): RespondOutcome {
    return this.#active().respond(requestId, response);
  }

  /** Run a local slash command, e.g. `runCommand("compact", ["focus on tests"])`. */
  runCommand(name: string, args: readonly string[] = []): Promise<TurnResult> {
    return this.send(["/" + name, ...args].join(" "));
  }

  /** Switch the permission mode now, also while a turn runs; the next tool call uses it. */
  setPermissionMode(
    mode: PermissionMode,
    options?: { confirmYolo?: boolean; scopeRevision?: string },
  ): void | Promise<void> {
    return this.#active().setPermissionMode(mode, options);
  }

  /** Refresh the live scope before presenting a confirmation. */
  refreshPermissionScope(): Promise<void> {
    return this.#active().refreshPermissionScope();
  }

  /** Remove an exact approval from this live conversation. */
  revokePermissionGrant(grantId: string): void {
    this.#active().revokePermissionGrant(grantId);
  }

  /** Re-enable automatic review for the next call. Does not answer or replay pending approvals. */
  retryAutoReview(): void {
    this.#active().retryAutoReview();
  }

  /** Switch the model for this session now, also while a turn runs; `"default"` clears the override. */
  setModel(model: string): void {
    this.#active().setModel(model);
  }

  /** Turn extended thinking on (adaptive where the model supports it), off, or to a token budget. */
  setThinking(setting: ThinkingSetting): void {
    this.#active().setThinking(setting);
  }

  /** Set the reasoning effort for this session; null leaves it to the model. */
  setEffort(effort: EffortLevel | null): void {
    this.#active().setEffort(effort);
  }

  /** Run a shell command without the model. Bash permission and sandbox rules still apply. */
  async runShell(command: string): Promise<ShellResult> {
    return this.#active().runShell(command);
  }

  /** Stop a background agent this session launched. */
  stopBackgroundAgent(agentId: string): boolean {
    return this.#active().stopBackgroundAgent(agentId);
  }

  /** Names of the tools the model is offered in the current mode. */
  getToolNames(): string[] {
    return this.#active().getToolNames();
  }

  /** Prompts the conversation can go back to, oldest first, and whether their files can be restored. */
  listCheckpoints(): SessionCheckpoint[] {
    return this.#active().listCheckpoints();
  }

  /**
   * Restore the files, the conversation, or both to how they were just before
   * a checkpoint's prompt. Rejects with `busy` while a turn runs; pass
   * `dryRun` to see what would change first.
   */
  rewind(options: RewindOptions): Promise<RewindResult> {
    return this.#active().rewind(options);
  }

  /**
   * How the next request would fill the context window, by category, with
   * the same totals `/context` prints. All figures are estimates.
   */
  async getContext(): Promise<SessionContext> {
    return this.#active().engineCall((engine) => engine.getContextBreakdown());
  }

  async getPermissionsView(): Promise<PermissionsViewData> {
    return this.#active().engineCall((engine) => engine.getPermissionsView());
  }

  async mutatePermissionRule(
    op: "allow" | "deny" | "remove",
    rule: string,
    scope: SettingSource,
  ): Promise<PermissionsViewData> {
    return this.#active().engineCall((engine) => engine.mutatePermissionRule(op, rule, scope));
  }

  async mutatePlugin(action: PluginMutation): Promise<PluginViewData> {
    return this.#active().engineCall((engine) => engine.mutatePlugin(action));
  }

  async previewPlugin(pluginId: string): Promise<PluginInstallPreview> {
    return this.#active().engineCall((engine) => engine.previewPlugin(pluginId));
  }

  async refreshPluginView(): Promise<PluginViewData> {
    return this.#active().engineCall((engine) => engine.refreshPluginView());
  }

  /**
   * Experimental. A page of the session's request and decision records,
   * oldest first: from its record file, or, when it keeps none, from the
   * latest records in memory. Pass the page's `cursor` to read on. Fails with
   * `invalid_argument` for a malformed query, `aborted` when `signal` aborts,
   * and `trace` when the record file cannot be read as this session's.
   */
  async getTrace(query?: TraceQuery): Promise<TracePage> {
    const controller = this.#active();
    const normalized = traceQueryOf(query);
    return readingTrace(() => controller.readTrace(normalized));
  }

  /**
   * Experimental. Listen to the session's records as they are made: a
   * request going out, a request finished, a decision. Events are copies;
   * the listener runs while the session works, so keep it quick. Separate
   * from `subscribe()`: these events have no `seq`. Returns an unsubscribe
   * function; listening ends when the session closes.
   */
  subscribeTrace(listener: (event: TraceEvent) => void): () => void {
    return this.#active().subscribeTrace(listener);
  }

  /** Receive every event, starting with a `state_snapshot`. Returns an unsubscribe function. */
  subscribe(listener: SessionEventListener): () => void {
    return this.#controller.hub.subscribe(listener);
  }

  /** The event stream as an async iterator; ends when the session closes or `signal` aborts. */
  events(signal?: AbortSignal): AsyncIterableIterator<SessionEvent> {
    return this.#controller.hub.stream(signal);
  }

  /** Stop the running turn, settle pending requests, and release the session. */
  close(): Promise<void> {
    // A replaced handle no longer owns the conversation; its successor does.
    if (this.#replacedBy !== null) return Promise.resolve();
    return this.#controller.close();
  }

  /** @internal */
  markReplaced(sessionId: string): void {
    this.#replacedBy = sessionId;
  }

  #active(): SessionController {
    if (this.#replacedBy !== null) {
      throw new AgentSdkError("replaced", `Session ${this.id} was replaced by ${this.#replacedBy}.`);
    }
    return this.#controller;
  }
}
