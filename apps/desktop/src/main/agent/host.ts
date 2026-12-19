import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import type {
  AgentMethod,
  HostStatus,
  InitializeResult,
  ParamsOf,
  ResultOf,
  SessionEvent,
  SessionState,
  StoredSessionSummary,
  TraceEvent,
} from "../../shared/agent";
import { RPC_PROTOCOL_VERSION } from "../../shared/agent";
import { type LaterText, shown, t, tLater, type Wording } from "../../shared/i18n";
import { RpcClient, RpcError } from "./rpc";

/** How to start the Agent process; read again for every launch, so preference changes apply on restart. */
export interface LaunchCommand {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface HostOptions {
  cwd: string;
  /** The Agent to run, passed to `initialize`; unset runs the workspace's default Agent. */
  harness?: string;
  launch(): LaunchCommand;
  clientVersion: string;
  autoRestart(): boolean;
  onStatus(status: HostStatus): void;
  onEvent(event: SessionEvent): void;
  /** Requests and decisions of the sessions the process has open. */
  onTraceEvent(event: TraceEvent): void;
  onLog(level: "warn" | "error", message: string): void;
  onSessionUpdated(session: StoredSessionSummary): void;
}

type Trust = "persisted" | "session";

/** Give up restarting after this many crashes within the window. */
const CRASH_LIMIT = 3;
const CRASH_WINDOW_MS = 60_000;
const RESTART_DELAY_MS = 1000;
const SHUTDOWN_TIMEOUT_MS = 3000;
/** How long an exited process's remaining output may take to arrive before the exit is reported. */
const OUTPUT_DRAIN_MS = 1000;

/** Why a process could not be used, kept unworded so the status follows a change of language. */
class InitFailure extends Error {
  constructor(readonly wording: LaterText) {
    super(shown(wording));
  }
}

/**
 * One `eagent --rpc` process serving one workspace with one Agent. It
 * initializes the process with the trust mode the user chose and the Agent,
 * forwards session events, keeps track of the sessions it opened, and
 * restarts a crashed process, reopening those sessions.
 */
export class AgentHost {
  readonly #options: HostOptions;
  #status: HostStatus = { state: "stopped" };
  #child: ChildProcessWithoutNullStreams | null = null;
  #rpc: RpcClient | null = null;
  #ready: Promise<void> | null = null;
  #trust: Trust = "persisted";
  #stopping = false;
  /** Why `initialize` failed; the process is stopped and the host reports it as crashed, without restarting. */
  #initFailure: Wording | null = null;
  #crashes: number[] = [];
  /** Whether the current process finished initializing. */
  #reachedReady = false;
  readonly #open = new Set<string>();
  /** Last event sequence per session, so a snapshot can say which events it already contains. */
  readonly #lastSeq = new Map<string, number>();

  constructor(options: HostOptions) {
    this.#options = options;
  }

  get status(): HostStatus {
    return this.#status;
  }

  get trust(): Trust {
    return this.#trust;
  }

  openSessions(): string[] {
    return [...this.#open];
  }

  /** Start the process unless it is already running or starting. */
  start(trust?: Trust): Promise<void> {
    if (trust) this.#trust = trust;
    if (this.#ready && this.#status.state !== "crashed" && this.#status.state !== "stopped") return this.#ready;
    return this.#launch([]);
  }

  /** Restart with another trust mode; trust is decided when the workspace initializes. */
  async restart(trust: Trust): Promise<void> {
    const reopen = this.openSessions();
    await this.stop();
    this.#trust = trust;
    await this.#launch(reopen);
  }

  async call<M extends AgentMethod>(method: M, params: ParamsOf<M>): Promise<ResultOf<M>> {
    const rpc = await this.#connection();
    const result = await rpc.request<ResultOf<M>>(method, params);
    if (method === "session/create" || method === "session/resume") this.#open.add((result as ResultOf<"session/create">).sessionId);
    if (method === "session/close") this.#open.delete((params as ParamsOf<"session/close">).sessionId);
    return result;
  }

  /**
   * The session state together with the sequence number of the last event
   * it includes. Events and responses share one ordered stream, so every
   * event sent before the response has been counted when it arrives.
   */
  async snapshot(sessionId: string): Promise<{ state: SessionState; seq: number }> {
    const state = await this.call("session/state", { sessionId });
    return { state, seq: this.#lastSeq.get(sessionId) ?? -1 };
  }

  async stop(): Promise<void> {
    const child = this.#child;
    const rpc = this.#rpc;
    if (!child || !rpc) return;
    this.#stopping = true;
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    const timeout = <T>(ms: number, value: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));
    await Promise.race([rpc.request("shutdown").catch(() => {}), timeout(SHUTDOWN_TIMEOUT_MS, undefined)]);
    if ((await Promise.race([exited.then(() => true), timeout(SHUTDOWN_TIMEOUT_MS, false)])) === false) child.kill("SIGKILL");
    await exited;
  }

  async #connection(): Promise<RpcClient> {
    if (!this.#ready) throw new RpcError({ code: 0, message: t("Agent 进程没有启动") });
    await this.#ready;
    if (!this.#rpc) throw new RpcError({ code: 0, message: t("Agent 进程已经退出") });
    return this.#rpc;
  }

  #setStatus(status: HostStatus): void {
    this.#status = status;
    this.#options.onStatus(status);
  }

  #launch(reopen: string[]): Promise<void> {
    this.#stopping = false;
    this.#initFailure = null;
    this.#reachedReady = false;
    this.#open.clear();
    this.#lastSeq.clear();
    this.#setStatus({ state: "starting" });

    let launch: LaunchCommand;
    try {
      launch = this.#options.launch();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.#setStatus({ state: "crashed", message, restarting: false, beforeReady: true });
      return Promise.reject(error);
    }
    const child = spawn(launch.command, launch.args, { cwd: this.#options.cwd, env: launch.env, stdio: "pipe" });
    const rpc = new RpcClient(child.stdout, child.stdin, (method, params) => this.#notify(method, params));
    this.#child = child;
    this.#rpc = rpc;

    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-8000);
    });
    // A write after the process died must not take the main process down.
    child.stdin.on("error", () => {});
    let exited = false;
    const onExit = (detail: LaterText | string) => {
      if (exited) return;
      exited = true;
      this.#onExit(child, detail, stderr);
    };
    child.once("exit", (code, signal) => {
      const detail = signal ? tLater("信号 {signal}", { signal }) : tLater("退出码 {code}", { code: String(code) });
      if (this.#stopping) return onExit(detail);
      // The process can exit before its last lines are read; deliver those events first, so the
      // exit ends a turn after them. A process of its own holding the pipe open must not delay the restart.
      const drained = new Promise<void>((resolve) => {
        if (child.stdout.readableEnded) resolve();
        else child.stdout.once("close", () => resolve());
      });
      const timeout = new Promise<void>((resolve) => setTimeout(resolve, OUTPUT_DRAIN_MS));
      void Promise.race([drained, timeout]).then(() => onExit(detail));
    });
    child.once("error", (error) => onExit(error.message));

    const ready = (async () => {
      const trust = this.#trust;
      const init = await rpc.request<InitializeResult>("initialize", {
        protocolVersion: RPC_PROTOCOL_VERSION,
        clientInfo: { name: "easy-agent-desktop", version: this.#options.clientVersion },
        trust,
        interactions: ["permission", "plan_approval", "question"],
        services: "background",
        traceEvents: true,
        ...(this.#options.harness ? { harness: { name: this.#options.harness } } : {}),
      });
      const { name, hash } = await rpc.request<{ name: string; hash: string }>("runtime/harness", {}).catch((error: unknown) => {
        // An `eagent` older than Agents runs only its default; it cannot run another one.
        if (this.#options.harness) throw new InitFailure(tLater("这个版本的 eagent 不能按 Agent 启动（{error}）", { error: (error as Error).message }));
        return { name: "default", hash: "" };
      });
      // Reopen before reporting ready, straight on the connection: `call()` waits for this very promise.
      for (const sessionId of reopen) {
        try {
          await rpc.request("session/resume", { sessionId });
          this.#open.add(sessionId);
        } catch (error) {
          this.#options.onLog("warn", t("会话 {session} 没能恢复：{error}", { session: sessionId, error: (error as Error).message }));
        }
      }
      this.#reachedReady = true;
      this.#setStatus({ state: "ready", init, trust, harness: { name, hash } });
    })();
    this.#ready = ready;
    ready.catch((error: unknown) => {
      // A process that did not initialize (an Agent that does not resolve) is no use; stop it and say why.
      if (child !== this.#child) return;
      this.#initFailure = error instanceof InitFailure ? error.wording : error instanceof Error ? error.message : String(error);
      this.#stopping = true;
      child.kill();
    });
    return ready;
  }

  #notify(method: string, params: unknown): void {
    if (method === "session/event") {
      const event = params as SessionEvent;
      this.#lastSeq.set(event.sessionId, event.seq);
      // `/resume <id>` moves an open session to another id; events from then on carry the new one.
      if (event.type === "session_replaced") this.#open.add(event.sessionId);
      this.#options.onEvent(event);
    } else if (method === "session/traceEvent") {
      this.#options.onTraceEvent(params as TraceEvent);
    } else if (method === "runtime/log") {
      const { level, message } = params as { level: "warn" | "error"; message: string };
      this.#options.onLog(level, message);
    } else if (method === "session/updated") {
      this.#options.onSessionUpdated((params as { session: StoredSessionSummary }).session);
    }
  }

  #onExit(child: ChildProcessWithoutNullStreams, detail: LaterText | string, stderr: string): void {
    if (child !== this.#child) return;
    this.#rpc?.close(t("Agent 进程已经退出"));
    this.#child = null;
    this.#rpc = null;
    if (this.#stopping) {
      this.#setStatus(this.#initFailure ? { state: "crashed", message: this.#initFailure, restarting: false, beforeReady: true } : { state: "stopped" });
      return;
    }
    const reopen = this.openSessions();
    const now = Date.now();
    this.#crashes = [...this.#crashes.filter((at) => now - at < CRASH_WINDOW_MS), now];
    const lastLine = stderr.trim().split("\n").filter(Boolean).pop();
    const ready = this.#reachedReady;
    const message = lastLine
      ? tLater("{line}（{detail}）", { line: lastLine, detail })
      : ready
        ? tLater("Agent 进程意外退出（{detail}）", { detail })
        : tLater("Agent 进程没能启动（{detail}）", { detail });
    // A process that never finished starting would fail the same way again; the person retries once the cause is fixed.
    const restarting = ready && this.#options.autoRestart() && this.#crashes.length < CRASH_LIMIT;
    this.#setStatus({ state: "crashed", message, restarting, sessions: reopen, ...(ready ? {} : { beforeReady: true }) });
    if (restarting) setTimeout(() => void this.#launch(reopen).catch(() => {}), RESTART_DELAY_MS);
  }
}
