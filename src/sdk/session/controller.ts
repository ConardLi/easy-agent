/**
 * SessionController — the conversation core behind an `AgentSession`.
 *
 * Owns one QueryEngine, the session scope its work runs in, the transcript,
 * pending interaction requests, and the background wake-up. It turns engine
 * events into session events, records them, and runs the follow-up turns a
 * plan decision asks for. Frontends never talk to it directly; they hold an
 * `AgentSession` handle, which can be swapped for a new one when `/resume`
 * moves the conversation to another session id.
 */

import {
  getAutoReviewStatus,
  resetAutoModeState,
  reviewGeneration,
  subscribeAutoReview,
} from "../../permissions/autoModeState.js";
import { randomUUID } from "node:crypto";
import { SessionGrants } from "../../permissions/sessionGrants.js";
import { managedMode, permissionScopeFor } from "../../permissions/scope.js";
import { loadPermissionSettings } from "../../permissions/rules.js";
import type { PermissionScope } from "../../permissions/types.js";
import * as path from "node:path";
import type { MessageParam } from "@anthropic-ai/sdk/resources/messages.js";
import { classifyUserInput } from "../../commands/inputClassification.js";
import { getPlanFilePath, readPlan } from "../../context/plans.js";
import { addPastedImage, consumePastedImage, imageRefToken, type PastedImage } from "../../core/pastedImages.js";
import { type PendingInsertion, QueryEngine, type QueryEngineEvent } from "../../core/queryEngine.js";
import type {
  PermissionDecision,
  PermissionMode,
  PermissionRequest,
  PermissionRuleSet,
  PermissionSettings,
} from "../../permissions/permissions.js";
import { type CheckpointPosition, findCheckpoints } from "../../session/checkpoints.js";
import {
  configureFileHistory,
  FILE_HISTORY_TOOLS,
  fileHistoryEnabled,
  fileHistoryGetDiffStats,
  fileHistoryRewind,
  getFirstSnapshot,
  getSnapshotById,
  restoreFileHistorySnapshots,
} from "../../session/fileHistory.js";
import {
  type FileHistorySnapshotRecord,
  getTracePath,
  isSessionPersistenceEnabled,
  readCompactedHistory,
  readSessionTitle,
  toolUseIdsOf,
  writeGeneratedSessionTitle,
} from "../../session/storage.js";
import { generateSessionTitle, titleSourceOf } from "../../session/autoTitle.js";
import { harnessSettingFor } from "../../harness/active.js";
import { debugLog } from "../../utils/log.js";
import { getAsyncAgentsForScope, killAsyncAgent, subscribeAsyncAgents } from "../../state/asyncAgentStore.js";
import { clearAllBashProgress, subscribeBashProgress } from "../../state/bashProgressStore.js";
import { clearAllMcpProgress, subscribeMcpProgress } from "../../state/mcpProgressStore.js";
import {
  nextNotificationBatch,
  type NotificationBatch,
  subscribePendingNotifications,
} from "../../state/notificationStore.js";
import { runInSessionScope, type SessionScope } from "../../state/sessionScope.js";
import {
  clearAllSubAgentProgress,
  getSubAgentProgress,
  subscribeSubAgentProgress,
} from "../../state/subAgentProgressStore.js";
import { getTaskMode, subscribeTaskMode } from "../../state/taskModeStore.js";
import { getTaskListId, getTeamTaskListId, listTasks, subscribeTasks } from "../../state/taskStore.js";
import { getActiveTeam, subscribeActiveTeam } from "../../state/teamContext.js";
import { FileReadLedger } from "../../tools/fileReads.js";
import { ShellSession } from "../../tools/shellSession.js";
import { clearTodos, getTodos, setTodos, subscribeTodos } from "../../state/todoStore.js";
import { clearAllToolStatus, subscribeToolStatus } from "../../state/toolStatusStore.js";
import { bashTool } from "../../tools/bashTool.js";
import { base64ImageAsBlock } from "../../tools/imageUtils.js";
import { getAllTools, getToolsApiParams } from "../../tools/index.js";
import { resolveToolRenderMetadata } from "../../tools/capabilities.js";
import { parseTodos, todoWriteTool } from "../../tools/todoWriteTool.js";
import {
  toolResultText,
  type ToolContext,
  type UserQuestionRequest,
  type UserQuestionResponse,
} from "../../tools/Tool.js";
import type { Task } from "../../types/task.js";
import type { Usage } from "../../types/message.js";
import { nextLeadMailboxBatch, subscribeMailboxWrites } from "../../utils/teammateMailbox.js";
import {
  buildDefaultThinkingConfig,
  type EffortLevel,
  getSessionEffortLevel,
  setSessionEffortLevel,
  setSessionThinkingConfig,
  type ThinkingConfig,
} from "../../utils/thinking.js";
import { getModelMetadata } from "../../config/modelMetadata.js";
import { buildTokenBudgetSnapshot, getContextWindowForModel } from "../../utils/tokens.js";
import { AgentSdkError } from "../errors.js";
import { ConfigurationError, configurationErrorData } from "../../config/values.js";
import type {
  AgentSessionOptions,
  BackgroundAgentInfo,
  ImageInput,
  InsertResult,
  InteractionKind,
  InteractionRequest,
  InterruptOutcome,
  PermissionResponse,
  PlanApprovalResponse,
  RewindOptions,
  RewindResult,
  RewindScope,
  SendOptions,
  SessionCheckpoint,
  SessionEventBody,
  SessionState,
  SessionUsage,
  ShellResult,
  ThinkingSetting,
  TurnContinuation,
  TurnFailure,
  TurnResult,
  TurnSource,
} from "../types.js";
import { TurnDeadline } from "../../core/turnDeadline.js";
import { SessionControl, type SessionProgress, currentDispatch } from "../../core/sessionControl.js";
import { controlAction, type ControlReply } from "./controlInput.js";
import { BackgroundWake } from "./backgroundWake.js";
import { EventHub } from "./eventHub.js";
import { InteractionBroker } from "./interactions.js";
import { TranscriptRecorder } from "./transcriptRecorder.js";
import { TurnIndex } from "./turnIndex.js";
import { configureRequestTrace, traceLevel } from "../../trace/requestTrace.js";
import { sessionJournal, subscribeToJournal } from "../../trace/journal.js";
import { type NormalizedTraceQuery, readTraceFile, readTraceJournal } from "../../trace/traceReader.js";
import type { TraceEvent, TracePage } from "../../trace/traceView.js";
import { bindLifecycleSession, emitLifecycleEvent } from "../../hooks/lifecycle.js";
import { flushRequestTraces, traceWriteStats } from "../../trace/traceStore.js";

/** Rules a plan approval with "accept edits" adds for the rest of the session. */
export const PLAN_ACCEPT_EDITS_RULES = ["Write", "Edit", "Bash(npm *)", "Bash(npx *)"] as const;

const ALL_INTERACTIONS: readonly InteractionKind[] = ["permission", "plan_approval", "question"];
const PERMISSION_KINDS: readonly InteractionKind[] = ["permission", "plan_approval"];
const REWIND_SCOPES: readonly RewindScope[] = ["files", "conversation", "both"];
/** Restored files named in the note to the model; the rest are counted. */
const NOTE_FILE_LIMIT = 20;

export interface SessionControllerInit {
  scope: SessionScope;
  cwd: string;
  sessionId: string;
  model: string;
  options: AgentSessionOptions;
  permissionSettings: PermissionSettings;
  initialMessages: MessageParam[];
  /** Turn id of each initial message, aligned with `initialMessages`. */
  initialMessageIds: (string | null)[];
  initialUsage: Usage;
  fileHistorySnapshots: FileHistorySnapshotRecord[];
  /** Tool calls in `initialMessages` whose edits a files-only rewind restored. */
  revertedToolUses: string[];
  /** Called after `/resume` switched the conversation to `newSessionId`. */
  onSessionReplaced(previousSessionId: string, newSessionId: string): void;
  onClosed(sessionId: string): void;
  /** Called after the session got a generated title. */
  onTitled?(sessionId: string): void;
}

type PendingContinuation = { kind: "plan_followup" } | { kind: "feedback_followup"; feedback: string };

export class SessionController {
  readonly scope: SessionScope;
  readonly cwd: string;
  readonly hub: EventHub;
  #sessionId: string;
  readonly #persist: boolean;
  readonly #engine: QueryEngine;
  readonly #broker: InteractionBroker;
  readonly #recorder: TranscriptRecorder | null;
  readonly #turns: TurnIndex;
  readonly #wake: BackgroundWake | null;
  readonly #grants = new SessionGrants((permissionGrants) =>
    this.#emit({ type: "permission_grants_changed", permissionGrants }),
  );
  readonly #sessionRules: PermissionRuleSet = { allow: [], deny: [], grants: this.#grants };
  #permissionScope!: PermissionScope;
  #modeChange = 0;
  readonly #toolContext: ToolContext;
  readonly #init: SessionControllerInit;
  readonly #unsubscribers: Array<() => void> = [];

  #messages: MessageParam[];
  #usage: SessionUsage;
  #model: string;
  #modelSource: "default" | "session" = "default";
  #tasks: Task[] = [];
  /** Tool calls whose edits a files-only rewind restored while the conversation kept them. */
  #reverted: Set<string>;
  #busy = false;
  readonly #control = new SessionControl(() => this.#publishProgress());
  readonly #idleWaiters: Array<() => void> = [];
  /** Callers waiting on input they gave `insert()`, by the message the engine holds. */
  readonly #inserting = new Map<
    PendingInsertion,
    { resolve: (result: InsertResult) => void; reject: (error: unknown) => void }
  >();
  #turnId: string | null = null;
  #continuation: PendingContinuation | null = null;
  #closed = false;
  /** The title request after the first turn, once started; at most one per conversation. */
  #titling: { abort: AbortController; done: Promise<void> } | null = null;

  private constructor(init: SessionControllerInit) {
    this.#init = init;
    this.scope = init.scope;
    this.cwd = init.cwd;
    this.#sessionId = init.sessionId;
    this.#persist = init.options.persist !== false;
    this.#messages = [...init.initialMessages];
    this.#reverted = new Set(init.revertedToolUses);
    this.#model = init.model;
    this.#usage = { total: { ...init.initialUsage }, turn: null, lastCall: null, context: null };
    this.hub = new EventHub(
      () => this.#sessionId,
      () => this.getState(),
    );
    this.#turns = new TurnIndex(init.initialMessages, init.initialMessageIds);
    this.#recorder = this.#persist
      ? new TranscriptRecorder(this.cwd, () => this.#sessionId, this.#turns, init.initialMessages)
      : null;
    this.#broker = new InteractionBroker(
      new Set(init.options.interactions ?? ALL_INTERACTIONS),
      init.options.handlers ?? {},
      {
        opened: (request) => {
          this.#emit({ type: "request_opened", request });
          this.#publishProgress();
        },
        resolved: (request, resolution) => {
          this.#emit({ type: "request_resolved", requestId: request.id, kind: request.kind, resolution });
          this.#publishProgress();
        },
      },
    );
    this.#toolContext = this.#createToolContext();
    this.#engine = new QueryEngine({
      model: init.model,
      toolContext: this.#toolContext,
      initialMessages: init.initialMessages,
      initialUsage: init.initialUsage,
      permissionMode: managedMode() ?? init.options.permissionMode ?? init.permissionSettings.mode,
      permissionSettings: init.permissionSettings,
      sessionPermissionRules: this.#sessionRules,
      ...(init.options.defaultMaxTurns !== undefined ? { defaultMaxTurns: init.options.defaultMaxTurns } : {}),
      onPermissionRequest: (request) => this.#onPermissionRequest(request),
    });
    if (init.initialMessages.length) this.#usage.context = this.#contextUsage(null);
    this.#engine.onModeChange((mode, previousMode) => {
      this.#modeChange++;
      this.#emit({ type: "mode_changed", mode, previousMode });
    });
    this.#wake =
      init.options.autoWake === false
        ? null
        : new BackgroundWake({
            hasQueuedInput: () => this.#inScope(() => !!this.#nextBackgroundInput()),
            isIdle: () =>
              !this.#busy &&
              !this.#closed &&
              !this.#control.paused &&
              !this.#control.stopped &&
              this.#broker.list().length === 0,
            startTurn: () => this.send(""),
          });
  }

  /** Build a controller inside its scope and bind file history to the session. */
  static async create(init: SessionControllerInit): Promise<SessionController> {
    return runInSessionScope(init.scope, async () => {
      if (init.options.permissionMode === "yolo" || init.permissionSettings.mode === "yolo")
        throw new AgentSdkError(
          "invalid_argument",
          "Enable YOLO on a live session after inspecting the permission scope.",
        );
      const persist = init.options.persist !== false;
      await configureFileHistory(init.cwd, init.sessionId, { enabled: persist });
      if (persist && init.fileHistorySnapshots.length > 0) restoreFileHistorySnapshots(init.fileHistorySnapshots);
      const controller = new SessionController(init);
      controller.#permissionScope = await permissionScopeFor(init.cwd, init.permissionSettings, getAllTools());
      controller.#observeStores();
      configureRequestTrace({
        cwd: init.cwd,
        sessionId: () => controller.#sessionId,
        persist,
        turnId: () => controller.#engine.getCurrentMessageId(),
      });
      bindLifecycleSession(() => controller.#sessionId);
      return controller;
    });
  }

  get sessionId(): string {
    return this.#sessionId;
  }

  get closed(): boolean {
    return this.#closed;
  }

  // ─── State ──────────────────────────────────────────────────────────────

  getState(): SessionState {
    return this.#inScope(() => {
      const effort = getSessionEffortLevel();
      return {
        toolDisplay: Object.fromEntries(getAllTools().map((tool) => [tool.name, resolveToolRenderMetadata(tool)])),
        sessionId: this.#sessionId,
        cwd: this.cwd,
        busy: this.#busy,
        progress: this.getProgress(),
        turnId: this.#turnId,
        model: this.#model,
        modelSource: this.#modelSource,
        permissionMode: this.#engine.getPermissionMode(),
        permissionScope: structuredClone(this.#permissionScope),
        permissionGrants: this.#grants.list(),
        autoReview: getAutoReviewStatus(),
        taskMode: getTaskMode(),
        thinking: buildDefaultThinkingConfig(),
        effort: effort ?? null,
        messages: [...this.#messages],
        usage: structuredClone(this.#usage),
        pendingRequests: this.#broker.list(),
        todos: getTodos(this.#sessionId),
        tasks: [...this.#tasks],
        backgroundAgents: this.#backgroundAgents(),
        revertedToolUses:
          this.#reverted.size > 0 ? toolUseIdsOf(this.#messages).filter((id) => this.#reverted.has(id)) : [],
      };
    });
  }

  /** Names of the tools the model is offered in the current mode. */
  getToolNames(): string[] {
    return this.#inScope(() =>
      getModelMetadata(this.#model).tools
        ? getToolsApiParams(this.#engine.getPermissionMode()).map((tool) => tool.name)
        : [],
    );
  }

  // ─── Turns ──────────────────────────────────────────────────────────────

  /** Switch the permission mode right away; a running turn sees it at its next tool call. */
  setPermissionMode(
    mode: PermissionMode,
    options?: { confirmYolo?: boolean; scopeRevision?: string },
  ): void | Promise<void> {
    this.#assertOpen();
    const ticket = ++this.#modeChange;
    return this.#inScope(() => {
      if (mode === "yolo") {
        if (options?.confirmYolo !== true)
          throw new AgentSdkError("invalid_argument", "YOLO requires explicit confirmation (confirmYolo).");
        if (this.#permissionScope.yoloBlockedReason)
          throw new AgentSdkError("invalid_argument", this.#permissionScope.yoloBlockedReason);
        const id = this.#sessionId;
        const expected = options.scopeRevision ?? this.#permissionScope.revision;
        return this.refreshPermissionScope().then(() => {
          this.#assertOpen();
          if (
            ticket !== this.#modeChange ||
            id !== this.#sessionId ||
            !expected ||
            expected !== this.#permissionScope.revision ||
            this.#permissionScope.yoloBlockedReason
          )
            throw new AgentSdkError(
              "invalid_argument",
              "Permission scope changed. Review the current scope and confirm YOLO again.",
            );
          this.#engine.setPermissionMode("yolo", true);
        });
      }
      const policy = managedMode();
      if (policy && policy !== mode)
        throw new AgentSdkError("invalid_argument", "Managed policy sets the permission mode.");
      this.#engine.setPermissionMode(mode);
    });
  }

  async refreshPermissionScope(): Promise<void> {
    this.#assertOpen();
    return this.#inScope(async () => {
      const previous = this.#permissionScope;
      const fresh = await permissionScopeFor(this.cwd, await loadPermissionSettings(this.cwd), getAllTools());
      this.#assertOpen();
      // Discard a late read if another check already installed a different snapshot.
      if (previous !== this.#permissionScope && fresh.revision !== this.#permissionScope.revision)
        throw new AgentSdkError("invalid_argument", "Permission scope changed during review.");
      if (
        this.#engine.getPermissionMode() === "yolo" &&
        (fresh.yoloBlockedReason || fresh.revision !== previous.revision)
      )
        this.#engine.setPermissionMode(managedMode() ?? "default");
      this.#permissionScope = fresh;
    });
  }

  revokePermissionGrant(grantId: string): void {
    this.#assertOpen();
    if (!this.#grants.revoke(grantId))
      throw new AgentSdkError("not_found", "This permission grant is no longer active.");
  }

  retryAutoReview(): void {
    this.#assertOpen();
    this.#inScope(resetAutoModeState);
  }

  /** Re-read permission rules and mode from the settings files. */
  reloadSettings(): Promise<void> {
    return this.#inScope(async () => {
      await this.#engine.reloadPermissionSettings();
      await this.refreshPermissionScope();
      this.#refreshContextWindow();
    });
  }

  /** Switch the model for this session now, also while a turn runs; `"default"` clears the override. */
  setModel(model: string): void {
    this.#assertOpen();
    const name = model.trim();
    if (!name) throw new AgentSdkError("invalid_argument", "The model name is empty.");
    const next = this.#inScope(() => this.#engine.setSessionModel(name === "default" ? null : name));
    this.#inScope(() => reviewGeneration(next.model));
    this.#model = next.model;
    this.#modelSource = next.source;
    this.#emit({ type: "model_changed", model: next.model, source: next.source });
    this.#inScope(() => this.#refreshContextWindow());
  }

  /** Turn extended thinking on (adaptive where the model supports it), off, or to a token budget. */
  setThinking(setting: ThinkingSetting): void {
    this.#assertOpen();
    let config: ThinkingConfig;
    if (setting === "off") config = { type: "disabled" };
    else if (setting === "on") config = { type: "adaptive" };
    else if (Number.isInteger(setting) && setting > 0) config = { type: "enabled", budgetTokens: setting };
    else throw new AgentSdkError("invalid_argument", 'Thinking must be "on", "off", or a positive token budget.');
    this.#inScope(() => setSessionThinkingConfig(config));
    this.#emit({ type: "thinking_changed", ...this.#thinkingState() });
  }

  /** Set the reasoning effort; null leaves it to the model. */
  setEffort(effort: EffortLevel | null): void {
    this.#assertOpen();
    this.#inScope(() => setSessionEffortLevel(effort ?? undefined));
    this.#emit({ type: "thinking_changed", ...this.#thinkingState() });
  }

  #thinkingState(): { thinking: ThinkingConfig; effort: EffortLevel | null } {
    return this.#inScope(() => ({ thinking: buildDefaultThinkingConfig(), effort: getSessionEffortLevel() ?? null }));
  }

  /** Validate eagerly, but never register image tokens while a submission is queued. */
  #prepareImages(images: readonly ImageInput[]): PastedImage[] {
    return images.map((image, index) => {
      const converted = base64ImageAsBlock(image.data, image.mimeType);
      if (!converted.ok) throw new AgentSdkError("invalid_argument", `Image ${index + 1}: ${converted.error}`);
      const { block, bytes, mediaType } = converted;
      return { block, bytes, mediaType, filename: `image-${index + 1}` };
    });
  }

  async send(input: string, options: SendOptions = {}): Promise<TurnResult> {
    this.#assertOpen();
    const { timeoutMs } = options;
    if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647))
      throw new AgentSdkError("invalid_argument", "timeoutMs must be an integer from 1 to 2147483647.");
    const deadline = timeoutMs === undefined ? undefined : new TurnDeadline(timeoutMs);
    const control = options.images?.length ? null : this.control(input);
    if (control) return { turnId: this.#turnId, handled: true, followUps: [], control };
    const text = input.trim();
    const images = this.#prepareImages(options.images ?? []);
    return options.queue ? this.#queueText(text, images, deadline) : this.#sendText(text, images, deadline);
  }

  /**
   * Add input to the running turn before its next model request. Input that
   * no request takes, commands, and input given while nothing runs go out
   * as the next turn.
   */
  async insert(input: string, options: Omit<SendOptions, "timeoutMs"> = {}): Promise<InsertResult> {
    this.#assertOpen();
    const control = options.images?.length ? null : this.control(input);
    if (control) return { turnId: this.#turnId, outcome: "inserted", control };
    const images = this.#prepareImages(options.images ?? []);
    const inputText = input.trim();
    if (this.#busy && this.#control.stopped)
      return { outcome: "blocked", turnId: this.#turnId, reason: "Task cancelled." };
    if (!inputText && !images.length) throw new AgentSdkError("invalid_argument", "There is no input to insert.");
    if (!this.#busy || inputText.startsWith("/")) {
      const result = await this.#queueText(inputText, images);
      return { outcome: "queued", turnId: result.turnId, result };
    }
    const ids = images.map(addPastedImage);
    const text = [inputText, ...ids.map(imageRefToken)].filter(Boolean).join("\n");
    return new Promise<InsertResult>((resolve, reject) => {
      const insertion: PendingInsertion = {
        text,
        settle: (outcome) => {
          this.#inserting.delete(insertion);
          resolve(
            outcome.inserted
              ? { outcome: "inserted", turnId: this.#turnId }
              : { outcome: "blocked", turnId: this.#turnId, reason: outcome.blocked },
          );
        },
      };
      this.#inserting.set(insertion, { resolve, reject });
      this.#engine.insertMessage(insertion);
    }).finally(() => {
      for (const id of ids) consumePastedImage(id);
    });
  }

  /** Send `text` once no turn is running. */
  async #queueText(text: string, images: PastedImage[], deadline?: TurnDeadline): Promise<TurnResult> {
    const generation = this.#control.generation;
    for (;;) {
      await this.waitForIdle(deadline);
      this.#assertOpen();
      if (this.#control.generation !== generation)
        return { handled: false, turnId: null, reason: "aborted", followUps: [] };
      try {
        return await this.#sendText(text, images, deadline);
      } catch (error) {
        // Lost a race with a turn the session started on its own; wait again.
        if (!(error instanceof AgentSdkError && error.code === "busy")) throw error;
      }
    }
  }

  async #sendText(input: string, images: PastedImage[], deadline?: TurnDeadline): Promise<TurnResult> {
    if (deadline?.expired)
      return {
        handled: false,
        turnId: null,
        reason: "aborted",
        timedOut: true,
        stopMessage: deadline.message,
        followUps: [],
      };
    const batch = input || images.length ? undefined : this.#inScope(() => this.#nextBackgroundInput());
    if (batch?.deadline && (!deadline || batch.deadline.remainingMs <= deadline.remainingMs)) deadline = batch.deadline;
    if (!input && !images.length && !batch) {
      return { turnId: null, handled: false, followUps: [] };
    }
    if (this.#busy) throw new AgentSdkError("busy", "A turn is already running in this session.");
    const ids = images.map(addPastedImage);
    const text = [input, ...ids.map(imageRefToken)].filter(Boolean).join("\n");
    // Busy spans the follow-up turns a plan decision triggers, so no other
    // input can slip in between a turn and its continuation.
    this.#busy = true;
    // A timeout belongs to this submission. Session-wide cancel() would
    // also stop unrelated jobs and invalidate every waiting submission.
    const release = deadline?.onExpiry(() => {
      this.#continuation = null;
      this.interrupt();
    });
    try {
      return await this.#inScope(() => this.#runTurn(text, text ? "user" : "background", deadline, batch));
    } finally {
      release?.();
      for (const id of ids) consumePastedImage(id);
      this.#release();
    }
  }

  #release(): void {
    // An interrupt during final cleanup belongs only to the turn being released.
    this.#engine.clearPendingInterrupt();
    // Inserted input no request took runs next, before anything else waiting.
    const leftover = this.#closed || this.#control.stopped ? undefined : this.#engine.takeLeftoverInsertion();
    if (leftover) {
      void this.#runLeftover(leftover);
      return;
    }
    this.#busy = false;
    for (const resolve of this.#idleWaiters.splice(0)) resolve();
    this.#wake?.poke();
  }

  /** Run inserted input that no request took as a turn of its own; the session stays busy until it ends. */
  async #runLeftover(insertion: PendingInsertion): Promise<void> {
    const waiter = this.#inserting.get(insertion);
    this.#inserting.delete(insertion);
    try {
      const result = await this.#inScope(() => this.#runTurn(insertion.text, "user"));
      waiter?.resolve({ outcome: "queued", turnId: result.turnId, result });
    } catch (error) {
      waiter?.reject(error);
    } finally {
      this.#release();
    }
  }

  // ─── Checkpoints ────────────────────────────────────────────────────────

  /** Prompts the conversation can go back to, oldest first. */
  listCheckpoints(): SessionCheckpoint[] {
    this.#assertOpen();
    return this.#inScope(() => this.#positions().map((position) => this.#checkpoint(position)));
  }

  /**
   * Restore the files, the conversation, or both to how they were just before
   * a checkpoint's prompt. Runs only while no turn is running; a dry run
   * reports the same result without changing anything.
   */
  async rewind(options: RewindOptions): Promise<RewindResult> {
    this.#assertOpen();
    if (!REWIND_SCOPES.includes(options.scope)) {
      throw new AgentSdkError("invalid_argument", 'The rewind scope must be "files", "conversation", or "both".');
    }
    if (options.paths !== undefined) {
      if (options.scope !== "files") {
        throw new AgentSdkError("invalid_argument", 'Only a "files" rewind can be limited to some paths.');
      }
      if (options.paths.length === 0 || options.paths.some((file) => typeof file !== "string" || file.length === 0)) {
        throw new AgentSdkError("invalid_argument", "List at least one file path to rewind.");
      }
    }
    if (this.#busy) throw new AgentSdkError("busy", "Wait for the running turn to end before rewinding.");
    if (options.dryRun) return this.#inScope(() => this.#rewind(options));
    this.#busy = true;
    try {
      return await this.#inScope(() => this.#rewind(options));
    } finally {
      this.#release();
    }
  }

  async #rewind({ to, scope, paths, dryRun = false }: RewindOptions): Promise<RewindResult> {
    const position = to === undefined ? null : this.#positions().find((candidate) => candidate.id === to);
    if (position === undefined) throw new AgentSdkError("not_found", `No checkpoint ${to} in this conversation.`);
    const withFiles = scope !== "conversation";
    const withConversation = scope !== "files";
    if (withConversation && !position) {
      throw new AgentSdkError("invalid_argument", "Rewinding the conversation needs a checkpoint id.");
    }
    const snapshotId = position ? position.id : getFirstSnapshot()?.messageId;
    if (withFiles && !(fileHistoryEnabled() && snapshotId && getSnapshotById(snapshotId))) {
      throw new AgentSdkError(
        "not_found",
        position ? "No file checkpoint was taken before this message." : "This session has no file checkpoints.",
      );
    }

    const only = paths ? new Set(paths.map((file) => path.resolve(this.cwd, file))) : undefined;
    const stats = withFiles
      ? await fileHistoryGetDiffStats(snapshotId!, only)
      : { filesChanged: [], insertions: 0, deletions: 0 };
    const messages = this.#engine.getState().messages;
    const result: RewindResult = {
      scope,
      dryRun,
      checkpoint: position ? this.#checkpoint(position) : null,
      messagesRemoved: withConversation && position ? messages.length - position.start : 0,
      files: {
        paths: stats.filesChanged.map((file) => this.#relative(file)),
        insertions: stats.insertions,
        deletions: stats.deletions,
      },
    };
    if (dryRun) return result;

    // A files-only restore to the start of the session also undoes edits
    // before compaction. Persist their IDs for the read-only Changes view.
    const boundary = messages[1]?.content;
    const earlier =
      this.#recorder && !position && typeof boundary === "string" && boundary.startsWith("[CompactBoundary]")
        ? (await readCompactedHistory(this.cwd, this.#sessionId)).segments.flatMap((part) =>
            this.#editsSince(part, 0, only),
          )
        : [];
    const restored = withFiles ? (await fileHistoryRewind(snapshotId!, only)).map((file) => this.#relative(file)) : [];
    let kept = messages;
    let undone: string[] = [];
    if (withConversation && position) {
      kept = this.#engine.rewindConversation(position.start);
      this.#turns.rebase(kept);
      this.#messages = kept;
      this.#clearToolProgress();
      this.#restoreTodos(kept);
      await this.#recorder?.rewound(kept);
      this.#usage = { ...this.#usage, context: this.#contextUsage(null) };
    } else {
      undone = this.#editsSince(messages, position?.start ?? 0, only);
      for (const id of undone) this.#reverted.add(id);
      await this.#recorder?.filesRewound([...earlier, ...undone]);
      if (restored.length > 0) this.#engine.addContextNote(filesRestoredNote(restored));
    }
    this.#emit({
      type: "session_rewound",
      scope,
      checkpointId: position?.id ?? null,
      messageIndex: position?.index ?? null,
      messages: [...kept],
      files: restored,
      ...(paths ? { paths: paths.map((file) => this.#relative(path.resolve(this.cwd, file))) } : {}),
      revertedToolUses: undone,
    });
    if (withConversation) {
      this.#emit({ type: "messages_changed", messages: [...kept] });
      this.#emit({ type: "usage_changed", usage: structuredClone(this.#usage) });
    }
    return { ...result, files: { ...result.files, paths: restored } };
  }

  #positions(): CheckpointPosition[] {
    const messages = this.#engine.getState().messages;
    return findCheckpoints(messages, this.#turns.idsOf(messages));
  }

  #checkpoint(position: CheckpointPosition): SessionCheckpoint {
    return {
      id: position.id,
      messageIndex: position.index,
      prompt: position.prompt,
      files: fileHistoryEnabled() && getSnapshotById(position.id) !== undefined,
    };
  }

  /** Successful calls of the file-history tools from message `start` on, on the absolute paths in `only` when given. */
  #editsSince(messages: readonly MessageParam[], start: number, only?: ReadonlySet<string>): string[] {
    const tail = messages.slice(start);
    const failed = failedToolUses(tail);
    const within = (input: unknown): boolean => {
      if (!only) return true;
      const file = (input as { file_path?: unknown } | null)?.file_path;
      return typeof file === "string" && file.length > 0 && only.has(path.resolve(this.cwd, file));
    };
    return tail.flatMap((message) =>
      message.role === "assistant" && typeof message.content !== "string"
        ? message.content.flatMap((block) =>
            block.type === "tool_use" &&
            FILE_HISTORY_TOOLS.has(block.name) &&
            !failed.has(block.id) &&
            within(block.input)
              ? [block.id]
              : [],
          )
        : [],
    );
  }

  /** The todo list as the last successful TodoWrite left it in the remaining conversation. */
  #restoreTodos(messages: readonly MessageParam[]): void {
    const failed = failedToolUses(messages);
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]!;
      if (message.role !== "assistant" || typeof message.content === "string") continue;
      for (const block of [...message.content].reverse()) {
        if (block.type !== "tool_use" || block.name !== todoWriteTool.name || failed.has(block.id)) continue;
        const todos = parseTodos(block.input as Record<string, unknown>);
        if (Array.isArray(todos)) {
          setTodos(this.#sessionId, todos);
          return;
        }
      }
    }
    clearTodos(this.#sessionId);
  }

  #relative(file: string): string {
    const relative = path.relative(this.cwd, file);
    return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative : file;
  }

  /** Resolves once no turn is running. */
  waitForIdle(deadline?: TurnDeadline): Promise<void> {
    if (!this.#busy || this.#closed) return Promise.resolve();
    return new Promise((resolve) => {
      let release: (() => void) | undefined;
      const wake = () => {
        release?.();
        resolve();
      };
      this.#idleWaiters.push(wake);
      release = deadline?.onExpiry(() => {
        const index = this.#idleWaiters.indexOf(wake);
        if (index !== -1) this.#idleWaiters.splice(index, 1);
        resolve();
      });
    });
  }

  getProgress(): SessionProgress {
    return this.#control.snapshot(
      this.#broker.waiting(),
      getAsyncAgentsForScope(this.scope.id).filter((a) => a.status === "running").length,
    );
  }

  #publishProgress(): void {
    if (!this.#closed) this.#emit({ type: "progress_changed", progress: this.getProgress() });
  }

  control(input: string, turnId?: string): ControlReply | null {
    this.#assertOpen();
    const action = controlAction(input);
    if (!action) return null;
    const snapshot = this.getProgress();
    const active = this.#turnId || this.#control.paused || snapshot.background;
    // A control composed before the target turn ended must not affect a newer one.
    if (turnId && (snapshot.turnId !== turnId || !active)) return { action: "progress", progress: snapshot };
    if (!active || (action === "continue" && !this.#control.paused)) return null;
    const progress =
      action === "pause"
        ? this.pause()
        : action === "continue"
          ? this.resume()
          : action === "cancel"
            ? this.cancel()
            : this.getProgress();
    return { action, progress };
  }

  pause(): SessionProgress {
    this.#assertOpen();
    if (this.#turnId || this.getProgress().background) this.#control.pause();
    return this.getProgress();
  }

  resume(): SessionProgress {
    this.#assertOpen();
    this.#control.resume();
    this.#wake?.poke();
    return this.getProgress();
  }

  cancel(): SessionProgress {
    this.#assertOpen();
    if (!this.#busy && !this.#control.paused && !this.getProgress().background) return this.getProgress();
    this.#continuation = null;
    this.#control.cancel(this.#busy);
    for (let left = this.#engine.takeLeftoverInsertion(); left; left = this.#engine.takeLeftoverInsertion())
      left.settle({ inserted: false, blocked: "Cancelled before delivery." });
    this.#broker.dismissAll("interrupt");
    this.#engine.interrupt({ pending: this.#busy });
    for (const agent of getAsyncAgentsForScope(this.scope.id))
      if (agent.status === "running") killAsyncAgent(agent.agentId);
    return this.getProgress();
  }

  /**
   * Stop the running turn. A pending confirmation is denied (a question is
   * cancelled) first, so the tool call it guards gets a result and the
   * conversation stays well-formed; the turn then ends instead of handing the
   * denial back to the model.
   */
  interrupt(): InterruptOutcome {
    if (this.#closed) return "idle";
    const permission = this.#broker.find(PERMISSION_KINDS);
    const question = permission ? undefined : this.#broker.find(["question"]);
    const pending = permission ?? question;
    this.#control.resume();
    this.#broker.dismissAll("interrupt");
    if (pending) {
      this.#engine.interrupt();
      return permission ? "permission_denied" : "question_cancelled";
    }
    // While busy, an interrupt that lands between two steps of the turn still stops it.
    return this.#engine.interrupt({ pending: this.#busy }) ? "turn_aborted" : "idle";
  }

  respond(requestId: string, response: Parameters<InteractionBroker["respond"]>[1]) {
    this.#assertOpen();
    return this.#broker.respond(requestId, response);
  }

  /** Run a shell command directly, outside the model, under the normal Bash tool rules. */
  async runShell(command: string): Promise<ShellResult> {
    this.#assertOpen();
    const result = await this.#inScope(() => bashTool.call({ command }, { ...this.#toolContext }));
    return { output: toolResultText(result.content), isError: result.isError === true };
  }

  stopBackgroundAgent(agentId: string): boolean {
    const owned = getAsyncAgentsForScope(this.scope.id).some((agent) => agent.agentId === agentId);
    return owned && killAsyncAgent(agentId);
  }

  /** Engine operations used by the permission and plugin managers. */
  engineCall<T>(fn: (engine: QueryEngine) => Promise<T>): Promise<T> {
    this.#assertOpen();
    return this.#inScope(() => fn(this.#engine));
  }

  // ─── Records ────────────────────────────────────────────────────────────

  /**
   * A page of the session's records: its record file, after the records
   * already made are written, or, for a session that keeps no file, the
   * latest records in memory.
   */
  async readTrace(query: NormalizedTraceQuery): Promise<TracePage> {
    this.#assertOpen();
    const sessionId = this.#sessionId;
    const level = this.#inScope(() => {
      try {
        return traceLevel();
      } catch {
        return undefined;
      }
    });
    const common = { sessionId, ...(level ? { level } : {}) };
    if (this.#persist && this.#inScope(isSessionPersistenceEnabled)) {
      await flushRequestTraces();
      const page = await readTraceFile(await getTracePath(this.cwd, sessionId), sessionId, query);
      const writeErrors = traceWriteStats({ cwd: this.cwd, sessionId });
      return {
        ...common,
        source: "file",
        ...page,
        ...(writeErrors.dropped > 0 || writeErrors.failedWrites > 0 ? { writeErrors } : {}),
      };
    }
    // After `/resume`, the journal also holds the records of the session before.
    const journal = this.#inScope(() =>
      sessionJournal().entries.filter((entry) => {
        const owner = entry.value.kind === "token_count" ? undefined : entry.value.record.sessionId;
        return owner === undefined || owner === sessionId;
      }),
    );
    return {
      ...common,
      source: "memory",
      ...readTraceJournal(journal, query),
      skippedLines: 0,
      incompleteTail: false,
      dropped: 0,
    };
  }

  /** Listen to the session's records as they are made, until the session closes. */
  subscribeTrace(listener: (event: TraceEvent) => void): () => void {
    this.#assertOpen();
    let active = true;
    const remove = this.#inScope(() =>
      subscribeToJournal((event) => {
        if (!active || this.#closed) return;
        listener({ ...structuredClone(event), sessionId: this.#sessionId });
      }),
    );
    const unsubscribe = () => {
      active = false;
      remove();
    };
    this.#unsubscribers.push(unsubscribe);
    return unsubscribe;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#control.cancel(false);
    this.#wake?.dispose();
    for (const resolve of this.#idleWaiters.splice(0)) resolve();
    for (let left = this.#engine.takeLeftoverInsertion(); left; left = this.#engine.takeLeftoverInsertion()) {
      this.#inserting.get(left)?.reject(new AgentSdkError("closed", "The session closed before the input was sent."));
      this.#inserting.delete(left);
    }
    this.#broker.dismissAll("closed");
    this.#engine.interrupt();
    this.#titling?.abort.abort();
    await this.#toolContext.shell?.close();
    for (const unsubscribe of this.#unsubscribers.splice(0)) unsubscribe();
    this.hub.close();
    this.#init.onClosed(this.#sessionId);
    this.#inScope(() => emitLifecycleEvent("session.end", () => ({})));
    await this.#titling?.done;
    await flushRequestTraces();
  }

  async #runTurn(
    text: string,
    source: TurnSource,
    deadline?: TurnDeadline,
    batch?: NotificationBatch,
  ): Promise<TurnResult> {
    const turnId = randomUUID();
    return this.#control.run(
      turnId,
      () => this.#executeTurn(turnId, text, source),
      deadline,
      source === "user" ? undefined : (batch ?? { deadline }),
    );
  }

  async #executeTurn(turnId: string, text: string, source: TurnSource): Promise<TurnResult> {
    const { isLlmTriggering } = classifyUserInput(text);
    this.#turnId = turnId;
    this.#emit({ type: "turn_started", turnId, input: text, source, runsModel: isLlmTriggering });
    this.#publishProgress();

    let outcome: { handled: boolean; reason?: TurnResult["reason"] };
    let toolTurns: number | undefined;
    let stopMessage: string | undefined;
    // `/think` and `/effort` change the thinking settings without an engine event.
    const thinkingBefore = isLlmTriggering ? null : JSON.stringify(this.#thinkingState());
    try {
      // Open the turn before the engine adds the prompt, so its messages and
      // file-history snapshot share one id. Background wake-ups have no typed
      // prompt; the engine opens their turn itself.
      if (isLlmTriggering && text.length > 0) this.#engine.beginUserTurn();
      const run = this.#engine.submitMessage(text);
      for (;;) {
        const step = await run.next();
        if (step.done) {
          outcome = step.value;
          break;
        }
        if (step.value.type === "turn_complete") {
          toolTurns = step.value.turnCount;
          stopMessage = step.value.stopMessage;
        }
        await this.#onEngineEvent(step.value);
      }
      await this.#recorder?.flush();
      while (this.#control.paused) await this.#control.wait();
    } catch (error) {
      await this.#recorder?.flush().catch(() => {});
      this.#endTurn();
      this.#continuation = null;
      this.#control.finish("failed");
      this.#emit({ type: "turn_failed", turnId, error: serializeError(error) });
      throw error;
    }
    this.#endTurn();
    if (thinkingBefore !== null) {
      const after = this.#thinkingState();
      if (JSON.stringify(after) !== thinkingBefore) this.#emit({ type: "thinking_changed", ...after });
    }

    const deadline = currentDispatch()?.deadline;
    const expired = deadline?.expired;
    const continuation = this.#control.stopped || expired ? null : this.#continuation;
    this.#continuation = null;
    if (this.#control.stopped || expired) {
      outcome.reason = "aborted";
      stopMessage = expired && !this.#control.stopped ? deadline?.message : undefined;
    }
    this.#control.finish(
      outcome.reason === "aborted"
        ? "cancelled"
        : outcome.reason && outcome.reason !== "completed"
          ? "failed"
          : "completed",
    );
    this.#emit({
      type: "turn_completed",
      turnId,
      handled: outcome.handled,
      ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
      ...(toolTurns !== undefined ? { toolTurns } : {}),
      ...(stopMessage ? { stopMessage } : {}),
      ...(continuation ? { continuation: continuation.kind as TurnContinuation } : {}),
    });

    const result: TurnResult = {
      ...(expired && !this.#control.stopped ? { timedOut: true } : {}),
      turnId,
      handled: outcome.handled,
      ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
      ...(toolTurns !== undefined ? { toolTurns } : {}),
      ...(stopMessage ? { stopMessage } : {}),
      followUps: [],
    };
    if (outcome.reason === "completed") this.#startTitle();
    const followUp = await this.#runContinuation(continuation, deadline);
    if (followUp) result.followUps.push(followUp);
    else if (continuation && deadline?.expired && !this.#control.stopped) {
      // The plan decision completed but its follow-up expired before it
      // could start (e.g. while loading the approved plan). No turn ran.
      result.followUps.push({
        turnId: null,
        handled: false,
        reason: "aborted",
        timedOut: true,
        stopMessage: deadline.message,
        followUps: [],
      });
    }
    return result;
  }

  /**
   * After the first turn that reached the model, have the background model
   * name the session, when the session asked for it, keeps a transcript, has
   * no title yet, and the Agent's `session.autoTitle` is on. It runs beside
   * the next turns; a failure leaves the session untitled.
   */
  #startTitle(): void {
    if (this.#titling || this.#closed || this.#init.options.autoTitle !== true || !this.#persist) return;
    if (!titleSourceOf(this.#messages)) return;
    const sessionId = this.#sessionId;
    const messages = [...this.#messages];
    const abort = new AbortController();
    const run = async (): Promise<void> => {
      if (!isSessionPersistenceEnabled()) return;
      if (!(await harnessSettingFor<boolean>(this.cwd, "session.autoTitle", { current: true }))) return;
      if (await readSessionTitle(this.cwd, sessionId)) return;
      const title = await generateSessionTitle({ messages, model: this.#model, cwd: this.cwd, signal: abort.signal });
      if (!title || abort.signal.aborted || sessionId !== this.#sessionId) return;
      if (await writeGeneratedSessionTitle(this.cwd, sessionId, title)) this.#init.onTitled?.(sessionId);
    };
    const done = this.#inScope(run).catch((error: unknown) => {
      debugLog("session", "title-failed", { message: error instanceof Error ? error.message : String(error) });
    });
    this.#titling = { abort, done };
  }

  /** Settle the turn's leftover requests. */
  #endTurn(): void {
    this.#broker.dismissAll("turn_end");
    this.#turnId = null;
  }

  async #runContinuation(
    continuation: PendingContinuation | null,
    deadline?: TurnDeadline,
  ): Promise<TurnResult | null> {
    if (!continuation || this.#closed || this.#control.stopped || deadline?.expired) return null;
    if (continuation.kind === "plan_followup") {
      const planContent = await readPlan();
      if (!planContent || this.#control.stopped || this.#closed || deadline?.expired) return null;
      const prompt = this.#engine.clearContextAndImplement(planContent);
      this.#messages = [];
      this.#turns.rebase([]);
      await this.#recorder?.cleared();
      clearTodos(this.#sessionId);
      this.#emit({ type: "messages_changed", messages: [] });
      if (this.#control.stopped || this.#closed || deadline?.expired) return null;
      this.#emit({
        type: "notice",
        tone: "info",
        title: "Context cleared",
        body: "Starting fresh with the approved plan. Implementing...",
      });
      // Follow-ups are submitted like typed input, so they are trimmed too.
      if (this.#control.stopped || this.#closed || deadline?.expired) return null;
      return this.#runTurn(prompt.trim(), "plan_followup", deadline);
    }
    return this.#runTurn(
      `User rejected the plan. Feedback: ${continuation.feedback}\n\nPlease revise your plan based on this feedback.`.trim(),
      "feedback_followup",
      deadline,
    );
  }

  async #onEngineEvent(event: QueryEngineEvent): Promise<void> {
    switch (event.type) {
      case "text":
        this.#emit({ type: "text_delta", text: event.text });
        return;
      case "thinking_start":
        this.#emit({ type: "thinking_started" });
        return;
      case "thinking_delta":
        this.#emit({ type: "thinking_delta", thinking: event.thinking });
        return;
      case "thinking_done":
        this.#emit({
          type: "thinking_completed",
          thinking: event.thinking,
          ...(event.signature !== undefined ? { signature: event.signature } : {}),
        });
        return;
      case "redacted_thinking":
        this.#emit({ type: "redacted_thinking", data: event.data });
        return;
      case "tool_use_start": {
        const seeded = event.name === "Agent" ? getSubAgentProgress(event.id) : undefined;
        this.#emit({
          type: "tool_started",
          toolUseId: event.id,
          name: event.name,
          render: this.#toolRender(event.name),
          ...(seeded ? { subAgentProgress: seeded } : {}),
        });
        await this.#recorder?.toolStarted(event.name);
        return;
      }
      case "tool_use_input":
        if (event.partial_json) {
          this.#emit({ type: "tool_input_delta", toolUseId: event.id, partialJson: event.partial_json });
        }
        return;
      case "permission_request":
        // A record of a confirmation that already happened; the live request
        // went through `#onPermissionRequest`.
        return;
      case "tool_use_done":
        this.#emit({
          type: "tool_completed",
          toolUseId: event.id,
          name: event.name,
          render: this.#toolRender(event.name),
          input: event.input,
          result: event.result,
        });
        await this.#recorder?.toolCompleted(
          event.name,
          toolResultText(event.result.content).length,
          event.result.isError,
        );
        return;
      case "assistant_message":
        this.#emit({ type: "assistant_message", message: event.message });
        return;
      case "tool_result_message":
        this.#emit({ type: "tool_results", message: event.message });
        // The committed results replace the live cards; drop their progress.
        this.#clearToolProgress();
        return;
      case "messages_updated":
        this.#messages = event.messages;
        this.#turns.observe(event.messages, this.#engine.getCurrentMessageId());
        this.#emit({ type: "messages_changed", messages: event.messages });
        await this.#recorder?.sync(event.messages);
        return;
      case "usage_updated":
        this.#usage = {
          total: { ...event.totalUsage },
          turn: { ...event.turnUsage },
          lastCall: { ...event.lastCallUsage },
          context: this.#contextUsage(event.lastCallUsage),
        };
        this.#emit({ type: "usage_changed", usage: structuredClone(this.#usage) });
        await this.#recorder?.usage(event.turnUsage, event.totalUsage);
        return;
      case "command_progress":
        this.#emit({
          type: "command_progress",
          title: event.title,
          message: event.message,
          spinnerLabel: event.spinnerLabel,
        });
        return;
      case "command":
        this.#emit({ type: "command_output", kind: event.kind, message: event.message });
        await this.#recorder?.system(event.kind, event.message);
        return;
      case "notice":
        this.#emit({ type: "notice", tone: event.tone, title: event.title, body: event.body });
        return;
      case "resume_picker":
        this.#emit({ type: "command_view", view: { type: "resume_picker", sessions: event.sessions } });
        return;
      case "diff_view":
        this.#emit({ type: "command_view", view: { type: "diff", data: event.data } });
        return;
      case "memory_picker":
        this.#emit({ type: "command_view", view: { type: "memory_picker", items: event.items } });
        return;
      case "permissions_view":
        this.#emit({ type: "command_view", view: { type: "permissions", data: event.data } });
        return;
      case "plugin_view":
        this.#emit({ type: "command_view", view: { type: "plugins", data: event.data } });
        return;
      case "open_editor":
        this.#emit({ type: "editor_requested", filePath: event.filePath, label: event.label });
        return;
      case "compacted":
        this.#emit({
          type: "compacted",
          trigger: event.trigger,
          ...(event.summary !== undefined ? { summary: event.summary } : {}),
          ...(event.strategy ? { strategy: structuredClone(event.strategy) } : {}),
        });
        this.#turns.rebase(this.#engine.getState().messages);
        await this.#recorder?.compacted(event.trigger, this.#engine.getState().messages);
        return;
      case "model_changed":
        reviewGeneration(event.model);
        this.#model = event.model;
        this.#modelSource = event.source;
        this.#emit({ type: "model_changed", model: event.model, source: event.source });
        this.#refreshContextWindow();
        return;
      case "mode_changed":
      case "task_mode_changed":
        // Reported by the engine's mode callback and the task-mode store,
        // which also cover changes made by tools.
        return;
      case "session_cleared":
        this.#clearToolProgress();
        clearTodos(this.#sessionId);
        this.#turns.rebase(this.#engine.getState().messages);
        await this.#recorder?.cleared();
        this.#emit({ type: "session_cleared" });
        return;
      case "session_switched":
        await this.#switchSession(
          event.sessionId,
          event.messages,
          event.messageIds,
          event.totalUsage,
          event.fileHistorySnapshots,
          event.revertedToolUses,
        );
        return;
      case "token_warning":
        this.#emit({ type: "token_warning", warning: event.warning });
        return;
      case "api_retry":
        this.#emit({
          type: "api_retry",
          attempt: event.attempt,
          maxRetries: event.maxRetries,
          delayMs: event.delayMs,
          message: event.message,
        });
        return;
      case "stream_restart":
        this.#emit({ type: "stream_restart", reason: event.reason });
        return;
      case "error":
        this.#emit({ type: "error", message: event.error.message });
        await this.#recorder?.system("error", event.error.message);
        return;
      case "turn_complete":
      case "turn_usage":
        return;
    }
  }

  /** `/resume <id>` swapped the engine's conversation; rebind the session to it. */
  async #switchSession(
    sessionId: string,
    messages: MessageParam[],
    messageIds: (string | null)[],
    totalUsage: Usage,
    snapshots: FileHistorySnapshotRecord[],
    reverted: string[],
  ): Promise<void> {
    const previous = this.#sessionId;
    this.#clearToolProgress();
    clearTodos(previous);
    this.#toolContext.fileReads?.clear();
    this.#toolContext.shell?.forgetDirectory();
    this.#sessionId = sessionId;
    this.#messages = [...messages];
    this.#reverted = new Set(reverted);
    this.#turns.seed(messages, messageIds);
    this.#usage = {
      total: { ...totalUsage },
      turn: null,
      lastCall: null,
      context: messages.length ? this.#contextUsage(null) : null,
    };
    // The restored messages are already in the target session's file.
    this.#recorder?.rebase(this.#engine.getState().messages);
    if (this.#persist) {
      try {
        await configureFileHistory(this.cwd, sessionId);
        if (snapshots.length > 0) restoreFileHistorySnapshots(snapshots);
      } catch {
        // Checkpoints are best-effort; the conversation itself is already restored.
      }
    }
    this.#init.onSessionReplaced(previous, sessionId);
    // The conversation it switched to gets its own chance at a title.
    this.#titling?.abort.abort();
    this.#titling = null;
    resetAutoModeState();
    this.#grants.clear();
    this.#sessionRules.allow.length = 0;
    this.#sessionRules.deny.length = 0;
    if (this.#engine.getPermissionMode() === "yolo")
      this.#engine.setPermissionMode(managedMode() ?? this.#init.permissionSettings.mode);
    this.#emit({ type: "session_replaced", sessionId, messages: [...messages], totalUsage: { ...totalUsage } });
    this.#emit({ type: "state_snapshot", state: this.getState() });
    this.#emit({ type: "todos_changed", todos: getTodos(sessionId) });
    void this.#refreshTasks();
  }

  // ─── Permission and question bridges ────────────────────────────────────

  #toolRender(name: string) {
    const tool = getAllTools().find((candidate) => candidate.name === name);
    return resolveToolRenderMetadata(tool ?? { name });
  }

  async #onPermissionRequest(request: PermissionRequest): Promise<PermissionDecision> {
    const dispatch = currentDispatch();
    if (dispatch?.cancelled || this.#closed) return "deny";
    if (request.toolName !== "ExitPlanMode") {
      const response: PermissionResponse = await this.#broker.request<"permission">({
        kind: "permission",
        turnId: this.#turnId,
        toolUseId: request.toolUseId ?? null,
        toolName: request.toolName,
        render: this.#toolRender(request.toolName),
        input: request.input,
        summary: request.summary,
        risk: request.risk,
        ruleHint: request.ruleHint,
        ...(request.connection ? { connection: { ...request.connection } } : {}),
        ...(request.sessionGrant ? { sessionGrant: { ...request.sessionGrant } } : {}),
        ...(request.reason ? { reason: request.reason } : {}),
        ...(request.autoReview ? { autoReview: request.autoReview } : {}),
      });
      return dispatch?.cancelled || this.#closed ? "deny" : response.decision;
    }

    const planContent = this.#broker.isAnswered("plan_approval") ? await readPlan() : null;
    if (dispatch?.cancelled || this.#closed) return "deny";
    const response: PlanApprovalResponse = await this.#broker.request<"plan_approval">({
      kind: "plan_approval",
      turnId: this.#turnId,
      toolUseId: request.toolUseId ?? null,
      toolName: request.toolName,
      input: request.input,
      summary: request.summary,
      risk: request.risk,
      ruleHint: request.ruleHint,
      planContent,
      planFilePath: getPlanFilePath(),
    });
    return dispatch?.cancelled || this.#closed ? "deny" : this.#applyPlanDecision(response);
  }

  #applyPlanDecision(response: PlanApprovalResponse): PermissionDecision {
    if (response.decision === "reject") {
      if (response.feedback) this.#continuation = { kind: "feedback_followup", feedback: response.feedback };
      return "deny";
    }
    // Clearing the context implies accepting edits unless the caller opts out:
    // the fresh implementation turn has no planning history to justify each edit.
    if (response.acceptEdits ?? response.clearContext === true) {
      this.#sessionRules.allow.push(...PLAN_ACCEPT_EDITS_RULES);
    }
    if (response.clearContext) {
      // Stop the loop right after ExitPlanMode runs so the model does not
      // start implementing in the planning context; the follow-up turn starts
      // from a clean conversation with the approved plan.
      this.#continuation = { kind: "plan_followup" };
      this.#engine.interrupt();
    }
    return "allow_once";
  }

  #createToolContext(): ToolContext {
    const controller = this;
    return {
      cwd: this.cwd,
      fileReads: new FileReadLedger(),
      shell: new ShellSession(),
      validateYoloScope: async () => {
        const ticket = this.#modeChange;
        await this.refreshPermissionScope();
        return this.#engine.getPermissionMode() === "yolo" && ticket === this.#modeChange;
      },
      // A live getter: `/resume` changes the id after tools captured the context.
      get sessionId() {
        return controller.#sessionId;
      },
      requestUserQuestion: async (request: UserQuestionRequest): Promise<UserQuestionResponse | null> => {
        const dispatch = currentDispatch();
        while (dispatch?.paused) await dispatch.wait();
        if (dispatch?.cancelled || controller.#closed) return null;
        const response = await controller.#broker.request<"question">({
          kind: "question",
          turnId: controller.#turnId,
          questions: request.questions,
        });
        return !dispatch?.cancelled && "answers" in response ? { answers: response.answers } : null;
      },
    };
  }

  // ─── Store observers ────────────────────────────────────────────────────

  /**
   * Translate the stores tools publish into session events. Each listener runs
   * in this session's scope so its reads resolve to this session's state, and
   * global stores are filtered to this session's entries.
   */
  #observeStores(): void {
    const scoped =
      <A extends unknown[]>(fn: (...args: A) => void) =>
      (...args: A): void =>
        this.#inScope(() => fn(...args));
    const track = (unsubscribe: () => void): void => {
      this.#unsubscribers.push(unsubscribe);
    };

    track(
      subscribeToolStatus(
        scoped((toolUseId, status) =>
          this.#emit({ type: "tool_progress", toolUseId, progress: { kind: "status", status } }),
        ),
      ),
    );
    track(
      subscribeBashProgress(
        scoped((toolUseId, progress) =>
          this.#emit({ type: "tool_progress", toolUseId, progress: { kind: "bash", progress } }),
        ),
      ),
    );
    track(
      subscribeMcpProgress(
        scoped((toolUseId, progress) =>
          this.#emit({ type: "tool_progress", toolUseId, progress: { kind: "mcp", progress } }),
        ),
      ),
    );
    track(
      subscribeSubAgentProgress(
        scoped((toolUseId, progress) =>
          this.#emit({ type: "tool_progress", toolUseId, progress: { kind: "subagent", progress } }),
        ),
      ),
    );
    track(subscribeAutoReview(scoped((autoReview) => this.#emit({ type: "auto_review_changed", autoReview }))));
    track(subscribeTaskMode(scoped((mode) => this.#emit({ type: "task_mode_changed", mode }))));
    track(
      subscribeTodos((sessionId, todos) => {
        if (sessionId === this.#sessionId) this.#emit({ type: "todos_changed", todos });
      }),
    );
    track(
      subscribeTasks(
        scoped((taskListId) => {
          if (taskListId === this.#taskListId()) void this.#refreshTasks();
        }),
      ),
    );
    track(subscribeActiveTeam(scoped(() => void this.#refreshTasks())));
    track(
      subscribeAsyncAgents((_agentId, snapshot) => {
        if (snapshot === null || snapshot.ownerScopeId === this.scope.id) {
          this.#emit({ type: "background_agents_changed", agents: this.#backgroundAgents() });
          this.#publishProgress();
        }
      }),
    );
    if (this.#wake) {
      const wake = this.#wake;
      track(subscribePendingNotifications(() => wake.poke()));
      track(
        subscribeMailboxWrites(
          scoped((recipient, teamName) => {
            if (recipient === "team-lead" && getActiveTeam()?.teamName === teamName) wake.poke();
          }),
        ),
      );
    }
    void this.#refreshTasks();
  }

  #taskListId(): string {
    const team = getActiveTeam();
    return team ? getTeamTaskListId(team.teamName) : getTaskListId(this.#sessionId);
  }

  /** Re-read the task list from disk; stale reads are dropped. */
  async #refreshTasks(): Promise<void> {
    await this.#inScope(async () => {
      const taskListId = this.#taskListId();
      try {
        const tasks = await listTasks(taskListId);
        if (this.#closed || taskListId !== this.#taskListId()) return;
        this.#tasks = tasks;
        this.#emit({ type: "tasks_changed", tasks: [...tasks] });
      } catch {
        // A transient read error is retried by the next task mutation.
      }
    });
  }

  #backgroundAgents(): BackgroundAgentInfo[] {
    return getAsyncAgentsForScope(this.scope.id).map(
      ({ abortController: _abort, ownerScopeId: _owner, ...info }) => info,
    );
  }

  #nextBackgroundInput(): NotificationBatch | undefined {
    const team = getActiveTeam();
    return (team && nextLeadMailboxBatch(team.teamName)) ?? nextNotificationBatch();
  }

  #clearToolProgress(): void {
    clearAllSubAgentProgress();
    clearAllBashProgress();
    clearAllMcpProgress();
    clearAllToolStatus();
  }

  /** A model switch changes the available budget, not the previous request's usage. */
  #refreshContextWindow(): void {
    const context = this.#usage.context;
    if (!context) return;
    const window = getContextWindowForModel(this.#model);
    if (window === context.window) return;
    this.#usage.context = { tokens: context.tokens, window, percent: Math.round((context.tokens / window) * 100) };
    this.#emit({ type: "usage_changed", usage: structuredClone(this.#usage) });
  }

  /** Context size from the last request's usage, or estimated from the messages alone when it is null. */
  #contextUsage(lastCallUsage: Usage | null): SessionUsage["context"] {
    const messages = this.#engine.getState().messages;
    const snapshot = buildTokenBudgetSnapshot(messages, {
      model: this.#model,
      usage: lastCallUsage ?? { input_tokens: 0, output_tokens: 0 },
      usageAnchorIndex: lastCallUsage && messages.length > 0 ? messages.length - 1 : -1,
    });
    return {
      tokens: snapshot.estimatedConversationTokens,
      window: snapshot.contextWindow,
      percent: Math.round((snapshot.estimatedConversationTokens / snapshot.contextWindow) * 100),
    };
  }

  #emit(body: SessionEventBody): void {
    if (!this.#closed) this.hub.emit(body);
  }

  #inScope<T>(fn: () => T): T {
    return runInSessionScope(this.scope, fn);
  }

  #assertOpen(): void {
    if (this.#closed) throw new AgentSdkError("closed", "The session is closed.");
  }
}

/** What the model is told after the user restored files under it. */
function filesRestoredNote(files: readonly string[]): string {
  const named = files.slice(0, NOTE_FILE_LIMIT).join(", ");
  const more = files.length > NOTE_FILE_LIMIT ? ` and ${files.length - NOTE_FILE_LIMIT} more` : "";
  return (
    `The user restored these files to how they were before an earlier message, undoing the edits made since: ${named}${more}. ` +
    "Their contents may differ from what you read or wrote after that point; read a file again before editing it."
  );
}

/** Ids of the tool calls whose results in `messages` are errors. */
function failedToolUses(messages: readonly MessageParam[]): Set<string> {
  const failed = new Set<string>();
  for (const message of messages) {
    if (message.role !== "user" || typeof message.content === "string") continue;
    for (const block of message.content)
      if (block.type === "tool_result" && block.is_error) failed.add(block.tool_use_id);
  }
  return failed;
}

function serializeError(error: unknown): TurnFailure {
  if (error instanceof ConfigurationError) {
    const { code, reason, profiles } = configurationErrorData(error);
    return {
      name: error.name,
      message: error.message,
      code,
      ...(reason ? { reason } : {}),
      ...(profiles ? { profiles } : {}),
    };
  }
  return error instanceof Error
    ? { name: error.name, message: error.message }
    : { name: "Error", message: String(error) };
}

export type { InteractionRequest };
