/**
 * RPC server: the session SDK behind a JSON-RPC 2.0 connection.
 *
 * Every method maps onto one `AgentRuntime` or `AgentSession` call; the server
 * keeps no conversation state of its own beyond which sessions this
 * connection opened. Session events are forwarded as they are, so the RPC
 * layer cannot drift from the in-process SDK.
 *
 * The workspace bootstrap runs on `initialize`, not at startup, so a client
 * can choose the trust mode and learn about ignored project configuration
 * before anything from the workspace executes.
 */

import { type DefinedHarness, isDefinedHarness } from "../sdk/defineHarness.js";
import type { z } from "zod";
import { ConfigurationError, configurationErrorData } from "../config/values.js";
import { JsonRpcError as RpcError, JsonRpcPeer } from "../jsonrpc/peer.js";
import {
  AgentSdkError,
  INTERACTIVE_DEFAULT_MAX_TURNS,
  SESSION_PROTOCOL_VERSION,
  type AgentRuntime,
  type AgentRuntimeOptions,
  type AgentSession,
  type HarnessTarget,
  type InteractionKind,
  type InteractionResponse,
  type SessionEvent,
} from "../sdk/index.js";
import * as harnesses from "../sdk/harnessManagement.js";
import {
  type MethodName,
  MethodParams,
  type ParamsOf,
  RPC_PROTOCOL_VERSION,
  RpcErrorCode,
  SUPPORTED_RPC_PROTOCOL_VERSIONS,
} from "./protocol.js";

export interface RpcServerOptions {
  cwd: string;
  pluginDirs: readonly string[];
  version: string;
  /** Sends one serialized message to the client. */
  send(line: string): void;
  /** Called after `shutdown` was answered; the host should exit. */
  onShutdown(): void;
  /** Creates the workspace runtime; injectable for tests of the protocol layer. */
  createRuntime(options: AgentRuntimeOptions): Promise<AgentRuntime>;
  /** Diagnostics that must not go to the protocol stream. */
  logError(message: string): void;
  /** `--harness`: the Agent used when `initialize` names none. */
  harness?: HarnessTarget | DefinedHarness;
}

export { RpcError };

type Handler = (params: never) => Promise<unknown>;

export class RpcServer {
  readonly #options: RpcServerOptions;
  #runtime: AgentRuntime | null = null;
  /** Settles when a running `initialize` finishes; later requests wait for it. */
  #initializing: Promise<unknown> | null = null;
  #interactions: InteractionKind[] | undefined;
  /** `initialize` asked for `session/traceEvent` notifications. */
  #traceEvents = false;
  /** Sessions this connection opened, by id. A `/resume` switch adds the new id. */
  readonly #sessions = new Map<string, AgentSession>();
  readonly #peer: JsonRpcPeer;

  readonly #handlers: { [M in MethodName]: (params: ParamsOf<M>) => Promise<unknown> } = {
    initialize: (params) => this.#initialize(params),
    "runtime/capabilities": async () => this.#requireRuntime().getCapabilities(),
    "runtime/inventory": async ({ harness }) =>
      this.#requireRuntime().getInventory(harness !== undefined ? { harness: targetOf(harness) } : {}),
    "runtime/harness": async ({ name, spec }) =>
      this.#requireRuntime().getHarness(spec !== undefined ? { spec } : name !== undefined ? { name } : {}),
    "runtime/diffHarness": async ({ a, b, prompt }) =>
      this.#requireRuntime().diffHarness(targetOf(a), targetOf(b), prompt !== undefined ? { prompt } : {}),
    "runtime/reload": async () => this.#requireRuntime().reload(),
    "harness/list": async () => harnesses.listHarnesses(this.#workspace()),
    "harness/read": async ({ name }) => harnesses.readHarness(this.#agentName(name)),
    "harness/write": async ({ name, spec }) => harnesses.writeHarness(this.#agentName(name), spec),
    "harness/writePrompt": async ({ name, text }) => harnesses.writeHarnessPrompt(name, text),
    "harness/delete": async ({ name }) => harnesses.deleteHarness(this.#agentName(name)),
    "harness/rename": async ({ from, to }) => harnesses.renameHarness(from, to, this.#workspace()),
    "harness/export": async ({ name }) => harnesses.exportHarness(this.#agentName(name)),
    "harness/previewImport": async ({ data }) => harnesses.previewHarnessImport(data, this.#workspace()),
    "harness/import": async ({ data, fingerprint, name, replace }) => {
      this.#requireRuntime();
      return harnesses.importHarness(data, {
        fingerprint,
        ...(name !== undefined ? { name } : {}),
        ...(replace !== undefined ? { replace } : {}),
      });
    },
    "harness/setProjectDefault": async ({ name }) => harnesses.setProjectHarness(name, this.#workspace()),
    "mcp/approve": async ({ name, approved, scope }) =>
      this.#requireRuntime().approveMcpServer(name, approved, scope ?? "local"),
    "mcp/reconnect": async ({ name }) => this.#requireRuntime().reconnectMcpServer(name),
    "plugins/list": async () => this.#requireRuntime().listPlugins(),
    "plugins/preview": async ({ pluginId }) => this.#requireRuntime().previewPlugin(pluginId),
    "plugins/install": async ({ pluginId, scope, fingerprint }) =>
      this.#requireRuntime().mutatePlugin({
        op: "install",
        pluginId,
        scope: scope ?? "user",
        confirmedExecutableComponents: true,
        expectedFingerprint: fingerprint,
      }),
    "plugins/update": async ({ pluginId, scope, fingerprint }) =>
      this.#requireRuntime().mutatePlugin({
        op: "update",
        pluginId,
        scope: scope ?? "user",
        confirmedExecutableComponents: true,
        expectedFingerprint: fingerprint,
      }),
    "plugins/enable": async ({ pluginId, scope }) =>
      this.#requireRuntime().mutatePlugin({ op: "enable", pluginId, scope: scope ?? "user" }),
    "plugins/disable": async ({ pluginId, scope }) =>
      this.#requireRuntime().mutatePlugin({ op: "disable", pluginId, scope: scope ?? "user" }),
    "plugins/uninstall": async ({ pluginId, scope, keepData }) =>
      this.#requireRuntime().mutatePlugin({
        op: "uninstall",
        pluginId,
        scope: scope ?? "user",
        ...(keepData ? { keepData } : {}),
      }),
    "marketplace/add": async ({ source }) => this.#requireRuntime().mutatePlugin({ op: "marketplace-add", source }),
    "marketplace/update": async ({ name }) => this.#requireRuntime().mutatePlugin({ op: "marketplace-update", name }),
    "marketplace/remove": async ({ name }) => this.#requireRuntime().mutatePlugin({ op: "marketplace-remove", name }),
    "config/read": async () => this.#requireRuntime().readConfig(),
    "config/write": async ({ scope, key, value }) => this.#requireRuntime().writeConfig(scope, key, value ?? null),
    "workspace/trust": async ({ trusted }) => this.#requireRuntime().setWorkspaceTrust(trusted),
    "models/check": async ({ model }) => this.#requireRuntime().checkModel(model),
    "models/discover": async ({ connection, operationId }) =>
      this.#modelOperation(operationId, (signal) => this.#requireRuntime().discoverModels(connection, signal)),
    "models/probe": async ({ profile, operationId }) =>
      this.#modelOperation(operationId, (signal) => this.#requireRuntime().probeModel(profile, signal)),
    "models/cancel": async ({ operationId }) => {
      const op = this.#modelOperations.get(operationId);
      op?.abort();
      return { cancelled: !!op };
    },
    "models/metadata": async ({ profile }) => this.#requireRuntime().modelMetadata(profile),
    "models/save": async (options) => this.#requireRuntime().saveModels(options),
    "models/list": async ({ model }) => this.#requireRuntime().listModels(model),
    "session/create": async ({ persist, ...open }) =>
      this.#attach(
        await this.#requireRuntime().createSession({
          ...this.#sessionOptions(open),
          ...(persist === false ? { persist } : {}),
        }),
      ),
    "session/resume": async ({ sessionId, ...open }) => {
      const session = await this.#requireRuntime().resumeSession(sessionId, this.#sessionOptions(open));
      return { ...this.#attach(session), ...(session.harnessCheck ? { harness: session.harnessCheck } : {}) };
    },
    "session/list": async ({ limit, includeArchived }) => ({
      sessions: await this.#requireRuntime().listSessions({
        ...(limit !== undefined ? { limit } : {}),
        ...(includeArchived ? { includeArchived } : {}),
      }),
    }),
    "session/history": async ({ sessionId }) => this.#requireRuntime().readSessionHistory(sessionId),
    "session/read": async ({ sessionId }) => this.#requireRuntime().readSession(sessionId),
    "session/rename": async ({ sessionId, title }) => ({
      session: await this.#requireRuntime().renameSession(sessionId, title),
    }),
    "session/delete": async ({ sessionId }) => {
      await this.#requireRuntime().deleteSession(sessionId);
      return {};
    },
    "session/archive": async ({ sessionId, archived }) => ({
      session: await this.#requireRuntime().archiveSession(sessionId, archived),
    }),
    "session/fork": async ({ sessionId, title, fromMessage }) => ({
      session: await this.#requireRuntime().forkSession(sessionId, {
        ...(title !== undefined ? { title } : {}),
        ...(fromMessage !== undefined ? { fromMessage } : {}),
      }),
    }),
    "session/send": async ({ sessionId, input, queue, images, timeoutMs }) =>
      this.#session(sessionId).send(input, { queue, images, timeoutMs }),
    "session/progress": async ({ sessionId }) => this.#session(sessionId).getProgress(),
    "session/pause": async ({ sessionId }) => this.#session(sessionId).pause(),
    "session/continue": async ({ sessionId }) => this.#session(sessionId).resume(),
    "session/cancel": async ({ sessionId }) => this.#session(sessionId).cancel(),
    "session/control": async ({ sessionId, input, turnId }) =>
      this.#session(sessionId).control(input, turnId) ?? { action: "input" },
    "session/insert": async ({ sessionId, input, images }) =>
      this.#session(sessionId).insert(input, images ? { images } : {}),
    "session/command": async ({ sessionId, name, args }) => this.#session(sessionId).runCommand(name, args ?? []),
    "session/respond": async ({ sessionId, requestId, response }) => ({
      outcome: this.#session(sessionId).respond(requestId, response as InteractionResponse),
    }),
    "session/interrupt": async ({ sessionId }) => ({ outcome: this.#session(sessionId).interrupt() }),
    "session/state": async ({ sessionId }) => {
      const session = this.#session(sessionId);
      await session.refreshPermissionScope();
      return session.getState();
    },
    "session/shell": async ({ sessionId, command }) => this.#session(sessionId).runShell(command),
    "session/retryAutoReview": async ({ sessionId }) => {
      this.#session(sessionId).retryAutoReview();
      return {};
    },
    "session/setPermissionMode": async ({ sessionId, mode, confirmYolo, scopeRevision }) => {
      await this.#session(sessionId).setPermissionMode(mode, { confirmYolo, scopeRevision });
      return {};
    },
    "session/revokePermissionGrant": async ({ sessionId, grantId }) => {
      this.#session(sessionId).revokePermissionGrant(grantId);
      return {};
    },
    "session/setModel": async ({ sessionId, model }) => {
      this.#session(sessionId).setModel(model);
      return {};
    },
    "session/setThinking": async ({ sessionId, thinking }) => {
      this.#session(sessionId).setThinking(thinking);
      return {};
    },
    "session/setEffort": async ({ sessionId, effort }) => {
      this.#session(sessionId).setEffort(effort);
      return {};
    },
    "session/stopBackgroundAgent": async ({ sessionId, agentId }) => ({
      stopped: this.#session(sessionId).stopBackgroundAgent(agentId),
    }),
    "session/context": async ({ sessionId }) => this.#session(sessionId).getContext(),
    "session/trace": async ({ sessionId, ...query }) => this.#requireRuntime().readTrace(sessionId, query),
    "session/checkpoints": async ({ sessionId }) => ({ checkpoints: this.#session(sessionId).listCheckpoints() }),
    "session/rewind": async ({ sessionId, toMessage, scope, paths, dryRun }) =>
      this.#session(sessionId).rewind({
        scope,
        ...(toMessage !== undefined ? { to: toMessage } : {}),
        ...(paths !== undefined ? { paths } : {}),
        ...(dryRun !== undefined ? { dryRun } : {}),
      }),
    "session/close": async ({ sessionId }) => {
      await this.#session(sessionId).close();
      this.#forgetClosedSessions();
      return {};
    },
    shutdown: async () => {
      // Runs after the response below is written.
      setImmediate(() => this.#options.onShutdown());
      return {};
    },
  };

  constructor(options: RpcServerOptions) {
    this.#options = options;
    this.#peer = new JsonRpcPeer({
      send: options.send,
      handleRequest: (method, params) => this.#dispatch(method, params),
      mapError: toRpcError,
      logError: options.logError,
    });
  }

  /** Handle one line from the client. Never throws; every failure becomes a response or a log line. */
  receive(line: string): Promise<void> {
    return this.#peer.receive(line);
  }

  readonly #modelOperations = new Map<string, AbortController>();

  async #modelOperation<T>(id: string | undefined, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const key = id ?? crypto.randomUUID();
    if (this.#modelOperations.has(key))
      throw new RpcError(RpcErrorCode.InvalidParams, "Model operation already running.");
    const op = new AbortController();
    this.#modelOperations.set(key, op);
    try {
      return await run(op.signal);
    } finally {
      this.#modelOperations.delete(key);
    }
  }

  /** Close every session and the runtime, after a running initialize settles. */
  async dispose(): Promise<void> {
    await this.#initializing?.catch(() => {});
    for (const operation of this.#modelOperations.values()) operation.abort();
    await this.#runtime?.dispose();
    this.#sessions.clear();
  }

  async #dispatch(method: string, params: unknown): Promise<unknown> {
    if (!Object.hasOwn(this.#handlers, method)) {
      throw new RpcError(RpcErrorCode.MethodNotFound, `Method not found: ${method}`);
    }
    const name = method as MethodName;
    // Clients may pipeline requests behind initialize; they run once it settles.
    if (name !== "initialize" && this.#initializing) await this.#initializing.catch(() => {});
    if (name !== "initialize" && !this.#runtime) {
      throw new RpcError(RpcErrorCode.NotInitialized, "Call initialize first.");
    }
    const schema: z.ZodType = MethodParams[name];
    const parsed = schema.safeParse(params ?? {});
    if (!parsed.success) {
      throw new RpcError(
        RpcErrorCode.InvalidParams,
        `Invalid params for ${name}: ${parsed.error.issues[0]?.message ?? "invalid"}`,
        {
          issues: parsed.error.issues.map(({ path, message }) => ({ path, message })),
        },
      );
    }
    return (this.#handlers[name] as Handler)(parsed.data as never);
  }

  #initialize(params: ParamsOf<"initialize">): Promise<unknown> {
    if (this.#runtime || this.#initializing) {
      return Promise.reject(new RpcError(RpcErrorCode.AlreadyInitialized, "initialize was already called."));
    }
    const running = this.#bootstrap(params);
    this.#initializing = running;
    return running.finally(() => {
      this.#initializing = null;
    });
  }

  async #bootstrap(params: ParamsOf<"initialize">): Promise<unknown> {
    if (!SUPPORTED_RPC_PROTOCOL_VERSIONS.includes(params.protocolVersion)) {
      throw new RpcError(
        RpcErrorCode.UnsupportedProtocolVersion,
        `Protocol version ${params.protocolVersion} is not supported.`,
        { supported: SUPPORTED_RPC_PROTOCOL_VERSIONS },
      );
    }
    const runtime = await this.#options.createRuntime({
      cwd: this.#options.cwd,
      pluginDirs: this.#options.pluginDirs,
      hardenPrivateData: false,
      services: false,
      ...(params.trust ? { trust: params.trust } : {}),
      ...(harnessOf(params.harness) ?? harnessOf(this.#options.harness) ?? {}),
      logger: {
        warn: (message) => this.#log("warn", message),
        error: (message) => this.#log("error", message),
      },
    });
    this.#runtime = runtime;
    runtime.subscribeSessions((event) => this.#notify("session/updated", { session: event.session }));
    this.#interactions = params.interactions;
    this.#traceEvents = params.traceEvents === true;
    await runtime.startServices({ mcpServers: true, wait: params.services === "wait" });
    return {
      protocolVersion: RPC_PROTOCOL_VERSION,
      sessionProtocolVersion: SESSION_PROTOCOL_VERSION,
      serverInfo: { name: "eagent", version: this.#options.version },
      workspace: { cwd: runtime.cwd, ...runtime.report },
      capabilities: runtime.getCapabilities(),
    };
  }

  #sessionOptions(open: { model?: string; permissionMode?: "default" | "plan" | "auto"; autoTitle?: boolean }) {
    return {
      ...(open.model ? { model: open.model } : {}),
      ...(open.permissionMode ? { permissionMode: open.permissionMode } : {}),
      ...(open.autoTitle ? { autoTitle: true } : {}),
      ...(this.#interactions ? { interactions: this.#interactions } : {}),
      // A long-running client is interactive, so it gets the terminal's tool-turn budget.
      defaultMaxTurns: INTERACTIVE_DEFAULT_MAX_TURNS,
    };
  }

  /** Forward the session's events and return its id and current state. */
  #attach(session: AgentSession): { sessionId: string; state: unknown } {
    this.#sessions.set(session.id, session);
    session.subscribe((event: SessionEvent) => {
      if (event.type === "session_replaced") {
        const successor = this.#runtime?.getSession(event.sessionId);
        if (successor) this.#sessions.set(successor.id, successor);
      }
      this.#notify("session/event", event);
    });
    if (this.#traceEvents) session.subscribeTrace((event) => this.#notify("session/traceEvent", event));
    return { sessionId: session.id, state: session.getState() };
  }

  #session(sessionId: string): AgentSession {
    const session = this.#sessions.get(sessionId);
    if (!session || session.closed) {
      throw new RpcError(RpcErrorCode.SessionNotFound, `No open session ${sessionId} on this connection.`, {
        sessionId,
      });
    }
    if (session.replacedBy !== null) {
      throw new RpcError(RpcErrorCode.AgentError, `Session ${sessionId} was replaced by ${session.replacedBy}.`, {
        code: "replaced",
        replacedBy: session.replacedBy,
      });
    }
    return session;
  }

  #forgetClosedSessions(): void {
    for (const [id, session] of this.#sessions) if (session.closed) this.#sessions.delete(id);
  }

  #requireRuntime(): AgentRuntime {
    if (!this.#runtime) throw new RpcError(RpcErrorCode.NotInitialized, "Call initialize first.");
    return this.#runtime;
  }

  /** Agent management works on the workspace the runtime serves, once `initialize` succeeded. */
  #workspace(): { cwd: string } {
    return { cwd: this.#requireRuntime().cwd };
  }

  #agentName(name: string): string {
    this.#requireRuntime();
    return name;
  }

  #log(level: "warn" | "error", message: string): void {
    this.#options.logError(message);
    this.#notify("runtime/log", { level, message });
  }

  #notify(method: string, params: unknown): void {
    this.#peer.notify(method, params);
  }
}

/** A `name` or `spec` target as the runtime takes it; neither is `default`. */
function targetOf(target: { name?: string; spec?: Record<string, unknown> }): HarnessTarget {
  if (target.spec !== undefined) return { spec: target.spec };
  return target.name !== undefined ? { name: target.name } : {};
}

/** `{ harness }` for a target that names an Agent, carries a spec, or names a session. */
function harnessOf(
  target: HarnessTarget | DefinedHarness | undefined,
): { harness: HarnessTarget | DefinedHarness } | undefined {
  if (isDefinedHarness(target)) return { harness: target };
  if (target?.spec !== undefined) return { harness: { spec: target.spec } };
  if (target?.name !== undefined) return { harness: { name: target.name } };
  if (target?.session !== undefined) return { harness: { session: target.session } };
  return undefined;
}

function toRpcError(error: unknown): RpcError | undefined {
  if (error instanceof ConfigurationError)
    return new RpcError(RpcErrorCode.AgentError, error.message, configurationErrorData(error));
  if (error instanceof AgentSdkError) return new RpcError(RpcErrorCode.AgentError, error.message, { code: error.code });
  // The SDK throws TypeError for a response that does not answer the request's kind.
  if (error instanceof TypeError) return new RpcError(RpcErrorCode.InvalidParams, error.message);
  return undefined;
}
