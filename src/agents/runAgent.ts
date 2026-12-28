/**
 * runChildAgent — execute one sub-agent invocation end-to-end.
 *
 * Builds the sub-agent's tool pool, sets up its system prompt, runs an
 * isolated agentic loop with its own message history, and pulls the final
 * text back as the result the parent will see.
 *
 * Responsibilities:
 *   - Filter the parent's tool pool through resolveAgentTools.
 *   - Build a fresh `MessageParam[]` containing only the prompt as the
 *     opening user message (no parent history → context isolation).
 *   - Run the same `query()` loop the parent uses, with its own maxTurns.
 *   - Share the parent's permission infrastructure (settings + session
 *     rules + onPermissionRequest) so an "allow_always" decision in the
 *     sub-agent persists across the whole turn.
 *
 * Handled elsewhere:
 *   - Background execution: runAsyncAgent.ts wraps this function.
 *   - Worktree isolation: AgentTool creates the worktree and passes it in
 *     through `cwdOverride`.
 *
 * Not supported: inheriting the parent conversation (fork mode) and
 * resuming a previous sub-agent session.
 */

import type { MessageParam } from "@anthropic-ai/sdk/resources/messages.js";
import { query, type LoopTerminationReason } from "../core/agenticLoop.js";
import type { Tool, ToolContext } from "../tools/Tool.js";
import type {
  PermissionDecision,
  PermissionMode,
  PermissionRequest,
  PermissionRuleSet,
  PermissionSettings,
} from "../permissions/permissions.js";
import { resolveAgentTools } from "./resolveAgentTools.js";
import type { AgentDefinition, AgentRunResult } from "./types.js";
import type { ContentBlock, Usage } from "../types/message.js";
import { drainUnreadMessages, formatMailboxAttachment } from "../utils/teammateMailbox.js";
import { markLeadingSource, markMessageSource } from "../core/messageSources.js";
import { describeSystemPrompt } from "../trace/requestTrace.js";
import { recordDecision } from "../trace/decisions.js";
import { activeHarness, harnessSetting, withHarness } from "../harness/active.js";
import { getAllTools } from "../tools/index.js";
import { buildSystemPromptWithLayout } from "../context/systemPrompt.js";
import {
  composeSubAgentHarness,
  describeNarrowing,
  overlayFromDefinition,
  type SubAgentNarrowing,
  type SubAgentOverlay,
} from "./overlay.js";

/** Streamed progress events forwarded to the parent's onProgress callback. */
export type AgentProgressEvent =
  | { type: "tool_use_start"; toolName: string }
  | { type: "tool_use_done"; toolName: string; isError?: boolean }
  | { type: "text"; text: string }
  | { type: "error"; text: string }
  | { type: "turn_complete"; reason: LoopTerminationReason }
  | { type: "tool_batch_done" }
  | {
      /**
       * Per-turn usage delta forwarded out of the inner agentic loop.
       * `cumulativeUsage` is everything the sub-agent has spent so far
       * (input + output + cache). The parent's AgentTool publishes this
       * to subAgentProgressStore so the SubAgentCard can show "28.0k
       * tokens" updating LIVE while the sub-agent is still working.
       */
      type: "turn_usage";
      cumulativeUsage: Usage;
      turnCount: number;
    };

export interface RunChildAgentParams {
  /** A Markdown definition; adapted with `overlayFromDefinition` when `overlay` is absent. */
  agentDefinition?: AgentDefinition;
  /** The sub-agent as a Harness overlay (Markdown definitions and Agents from `harnesses`). */
  overlay?: SubAgentOverlay;
  /** Self-contained task description — becomes the sub-agent's first user message. */
  prompt: string;
  /** The parent's full tool pool (will be filtered by resolveAgentTools). */
  availableTools: Tool[];
  /** Resolved model name for this sub-agent. */
  model: string;
  /** Parent's tool context — used for cwd + sessionId base + abort signal. */
  parentToolContext: ToolContext;
  permissionMode?: PermissionMode;
  permissionSettings?: PermissionSettings;
  sessionPermissionRules?: PermissionRuleSet;
  onPermissionRequest?: (request: PermissionRequest) => Promise<PermissionDecision>;
  /**
   * Headless flag — see RunQueryParams.shouldAvoidPermissionPrompts in
   * core/agenticLoop.ts. Set by `runAsyncAgentLifecycle` for backgrounded
   * sub-agents so any "ask" decision is auto-denied with a workaround
   * message instead of bubbling up to the parent UI: nobody is waiting on
   * a background agent to answer a prompt.
   */
  shouldAvoidPermissionPrompts?: boolean;
  abortSignal?: AbortSignal;
  /** Optional progress callback for surface in the UI. */
  onProgress?: (event: AgentProgressEvent) => void;
  /**
   * Override the working directory used by every sub-agent tool call
   * (Read/Write/Edit/Bash all resolve paths from `context.cwd`).
   * AgentTool sets this to the worktree path when `isolation: "worktree"`
   * is requested. Falls back to the parent's cwd when omitted.
   */
  cwdOverride?: string;
  /**
   * Optional sub-session-id override. The background path threads its
   * `agentId` through here so transcript files / TodoWrite scopes line
   * up with the public id the parent agent sees in the
   * `<task-notification>`.
   */
  sessionIdOverride?: string;
  /**
   * Agent Teams identity. When set, this sub-agent runs as a
   * named teammate:
   *   1. Its tool context exposes the identity so SendMessage's `from`
   *      field reflects the teammate's name (not "team-lead").
   *   2. Any unread mailbox messages for this teammate are drained and
   *      injected ahead of the opening user prompt — the teammate sees
   *      pending coordination notes the moment it starts thinking.
   *
   * Undefined when the sub-agent is a regular (un-named) Agent call; the
   * plain foreground and background paths are then unaffected.
   */
  teammateIdentity?: {
    agentId: string;
    agentName: string;
    teamName: string;
    runId?: string;
  };
}

/**
 * Walk back through assistant messages to find the most recent one with
 * actual text content. If the loop terminated mid-tool-call, the very last assistant message
 * may be a pure tool_use block — we want the last *textual* response.
 */
function extractFinalAssistantText(messages: MessageParam[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role !== "assistant") continue;
    const content = m.content;
    if (typeof content === "string") {
      const trimmed = content.trim();
      if (trimmed) return trimmed;
      continue;
    }
    const textBlocks = (content as ContentBlock[]).filter(
      (b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text",
    );
    const joined = textBlocks
      .map((b) => b.text)
      .join("\n")
      .trim();
    if (joined) return joined;
  }
  return "(Sub-agent completed but produced no text output.)";
}

function countToolUses(messages: MessageParam[]): number {
  let count = 0;
  for (const m of messages) {
    if (m.role !== "assistant") continue;
    const content = m.content;
    if (typeof content === "string") continue;
    for (const block of content as ContentBlock[]) {
      if (block.type === "tool_use") count++;
    }
  }
  return count;
}

/** What a sub-agent runs with, after its overlay is composed with the parent's Agent. */
export interface PreparedSubAgent {
  overlay: SubAgentOverlay;
  harness: import("../harness/resolve.js").ResolvedHarness;
  parentHarness: import("../harness/resolve.js").ResolvedHarness;
  cwd: string;
  tools: Tool[];
  invalidTools: string[];
  systemPrompt: string;
  maxTurns: number;
  permissionMode: PermissionMode;
  permissionSettings?: PermissionSettings;
  narrowed: SubAgentNarrowing[];
}

/**
 * Compose the sub-agent's overlay with the parent's Agent (the active one)
 * and build what it runs with: its harness, tools, system prompt, turn limit,
 * and permissions. Shared by every way a sub-agent runs.
 */
export async function prepareSubAgent(
  params: Pick<
    RunChildAgentParams,
    "agentDefinition" | "overlay" | "availableTools" | "parentToolContext" | "cwdOverride" | "permissionMode"
  > & { permissionSettings?: PermissionSettings },
): Promise<PreparedSubAgent> {
  const overlay = params.overlay ?? overlayFromDefinition(params.agentDefinition!);
  const parentHarness = activeHarness();
  const composed = composeSubAgentHarness(overlay, parentHarness, params.permissionMode ?? "default");
  const cwd = params.cwdOverride ?? params.parentToolContext.cwd;

  // Only tools of the parent's pool that the composed harness keeps, then the Markdown lists in their order.
  const kept = new Set(withHarness(composed.harness, () => getAllTools()).map((tool) => tool.name));
  const resolved = resolveAgentTools(
    {
      ...(overlay.tools ? { tools: [...overlay.tools] } : {}),
      ...(overlay.disallowedTools ? { disallowedTools: [...overlay.disallowedTools] } : {}),
    },
    params.availableTools.filter((tool) => kept.has(tool.name)),
  );

  let systemPrompt: string;
  if (overlay.prompt === "identity") {
    systemPrompt = overlay.definition?.getSystemPrompt() ?? identityOf(overlay);
    describeSystemPrompt(systemPrompt, [
      { component: `agent:${overlay.source}:${overlay.agentType}`, text: systemPrompt },
    ]);
  } else {
    const built = await withHarness(composed.harness, () => buildSystemPromptWithLayout({ cwd }));
    systemPrompt = built.text;
    describeSystemPrompt(systemPrompt, built.layout);
  }

  const settings = params.permissionSettings;
  const permissionSettings =
    settings && composed.addedRules.deny.length > 0
      ? { ...settings, deny: [...settings.deny, ...composed.addedRules.deny.filter((r) => !settings.deny.includes(r))] }
      : settings;

  return {
    overlay,
    harness: composed.harness,
    parentHarness,
    cwd,
    tools: resolved.resolvedTools,
    invalidTools: resolved.invalidTools,
    systemPrompt,
    maxTurns: overlay.maxTurns ?? harnessSetting<number>("features.subagentMaxTurns"),
    permissionMode: composed.permissionMode,
    ...(permissionSettings ? { permissionSettings } : {}),
    narrowed: composed.narrowed,
  };
}

function identityOf(overlay: SubAgentOverlay): string {
  const identity = overlay.values["prompt.identity"] as { text?: string } | undefined;
  return identity?.text ?? "";
}

export async function runChildAgent(params: RunChildAgentParams): Promise<AgentRunResult> {
  const startTime = Date.now();
  const prepared = await prepareSubAgent(params);
  const { overlay } = prepared;
  const agentType = overlay.agentType;

  // Sub-agent gets its own session id so its TodoWrite / Task state
  // doesn't pollute the parent's. Format keeps the parent's id as a
  // prefix for grep-ability when debugging from a session transcript.
  // The background path overrides this so the public agentId in
  // the <task-notification> matches the on-disk session scope.
  const subSessionId =
    params.sessionIdOverride ??
    (params.parentToolContext.sessionId
      ? `${params.parentToolContext.sessionId}/agent-${agentType}-${Date.now().toString(36)}`
      : `agent-${agentType}-${Date.now().toString(36)}`);

  const subPermissionMode: PermissionMode = prepared.permissionMode;

  const subToolContext: ToolContext = {
    // When isolation: "worktree" is requested, the AgentTool
    // passes the worktree path here so EVERY sub-agent tool call
    // (Read/Write/Edit/Bash) resolves against the isolated tree.
    cwd: prepared.cwd,
    abortSignal: params.abortSignal,
    sessionId: subSessionId,
    taskScope: params.teammateIdentity ? "team" : "session",
    // The sub-agent may change files the parent read; its own reads stay its own.
    ...(params.parentToolContext.fileReads ? { fileReads: params.parentToolContext.fileReads.clone() } : {}),
    // The session's background commands, and a working directory of its own.
    ...(params.parentToolContext.shell ? { shell: params.parentToolContext.shell.child() } : {}),
    // Sub-agent reads its own mode — isolating plan-mode transitions
    // (Enter/ExitPlanMode) from the parent's mode state.
    getPermissionMode: () => subPermissionMode,
    // Thread teammate identity into the sub-agent's tool
    // context so SendMessage's `from` resolves correctly.
    ...(params.teammateIdentity ? { teammateIdentity: params.teammateIdentity } : {}),
  };

  // Pre-loop mailbox drain.
  //
  // If this sub-agent is a named teammate, we read its inbox right
  // before kicking off the loop and prepend any unread messages as a
  // <teammate-messages> attachment in the opening user turn, so a
  // teammate always picks up pending mailbox traffic before its first
  // model call.
  const initialMessages: MessageParam[] = [];
  if (params.teammateIdentity) {
    const unread = await drainUnreadMessages(params.teammateIdentity.agentName, params.teammateIdentity.teamName);
    if (unread.length > 0) {
      const mail = `${formatMailboxAttachment(unread)}\n\n`;
      initialMessages.push(
        markLeadingSource(
          markMessageSource({ role: "user", content: `${mail}${params.prompt}` }, "subagent_prompt"),
          "team_message",
          mail,
        ),
      );
    } else {
      initialMessages.push(markMessageSource({ role: "user", content: params.prompt }, "subagent_prompt"));
    }
  } else {
    initialMessages.push(markMessageSource({ role: "user", content: params.prompt }, "subagent_prompt"));
  }

  // The sub-agent's id in hooks, request records, decisions, and events:
  // the id the parent got back for a background run or a teammate, a
  // per-invocation one in the foreground.
  const agentId = params.teammateIdentity?.agentId ?? params.sessionIdOverride ?? `${agentType}:${Date.now()}`;

  recordDecision("subagent", () => ({
    source: "agents",
    outcome: "started",
    agent: { id: agentId, type: agentType },
    detail: {
      name: agentType,
      source: overlay.source,
      ...(overlay.filePath ? { file: overlay.filePath } : {}),
      ...(overlay.pluginId ? { plugin: overlay.pluginId } : {}),
      harness: { name: prepared.harness.name, hash: prepared.harness.hash },
      parentHarness: { name: prepared.parentHarness.name, hash: prepared.parentHarness.hash },
      run: params.teammateIdentity ? "teammate" : params.shouldAvoidPermissionPrompts ? "background" : "foreground",
      isolation: params.cwdOverride && params.cwdOverride !== params.parentToolContext.cwd ? "worktree" : "none",
      model: params.model,
      permissionMode: subPermissionMode,
      maxTurns: prepared.maxTurns,
      tools: prepared.tools.map((tool) => tool.name),
      narrowed: prepared.narrowed,
    },
  }));

  const systemPrompt = prepared.systemPrompt;
  return withHarness(prepared.harness, async () => {
    const loop = query({
      messages: initialMessages,
      systemPrompt,
      tools: prepared.tools,
      model: params.model,
      abortSignal: params.abortSignal,
      toolContext: subToolContext,
      maxTurns: prepared.maxTurns,
      ...(params.teammateIdentity
        ? {
            beforeModelCall: async (): Promise<MessageParam[]> => {
              const unread = await drainUnreadMessages(
                params.teammateIdentity!.agentName,
                params.teammateIdentity!.teamName,
              );
              return unread.length > 0
                ? [markMessageSource({ role: "user", content: formatMailboxAttachment(unread) }, "team_message")]
                : [];
            },
          }
        : {}),
      permissionMode: subPermissionMode,
      permissionSettings: prepared.permissionSettings,
      sessionPermissionRules: params.sessionPermissionRules,
      onPermissionRequest: params.onPermissionRequest,
      shouldAvoidPermissionPrompts: params.shouldAvoidPermissionPrompts,
      subagentInfo: { agentId, agentType, readOnlyShell: overlay.source === "built-in" && agentType === "Explore" },
      // A backgrounded sub-agent has no one waiting on its result, so
      // a 529 capacity overload should fail fast rather than amplify load.
      // Interactive sub-agents stay foreground (retry 529).
      querySource: params.shouldAvoidPermissionPrompts ? "background" : "foreground",
    });

    let finalMessages: MessageParam[] = [];
    let totalUsage: Usage = { input_tokens: 0, output_tokens: 0 };
    let turnCount = 0;
    let reason: LoopTerminationReason = "completed";
    let stopMessage: string | undefined;

    while (true) {
      const { value, done } = await loop.next();
      if (done) {
        finalMessages = value.state.messages;
        totalUsage = value.usage;
        turnCount = value.state.turnCount;
        reason = value.reason;
        break;
      }
      if (value.type === "turn_complete") stopMessage = value.stopMessage;
      if (params.onProgress) {
        switch (value.type) {
          case "tool_use_start":
            params.onProgress({ type: "tool_use_start", toolName: value.name });
            break;
          case "tool_use_done":
            params.onProgress({
              type: "tool_use_done",
              toolName: value.name,
              isError: value.result.isError,
            });
            break;
          case "text":
            params.onProgress({ type: "text", text: value.text });
            break;
          case "error":
            params.onProgress({ type: "error", text: value.error.message });
            break;
          case "turn_complete":
            params.onProgress({ type: "turn_complete", reason: value.reason });
            break;
          case "tool_result_message":
            if (
              Array.isArray(value.message.content) &&
              value.message.content.some((block) => block.type === "tool_result")
            ) {
              params.onProgress({ type: "tool_batch_done" });
            }
            break;
          case "turn_usage":
            params.onProgress({
              type: "turn_usage",
              cumulativeUsage: value.cumulativeUsage,
              turnCount: value.turnCount,
            });
            break;
          default:
            break;
        }
      }
    }

    const totalToolUseCount = countToolUses(finalMessages);
    const finalText = extractFinalAssistantText(finalMessages);
    const totalDurationMs = Date.now() - startTime;
    const totalTokens = (totalUsage.input_tokens ?? 0) + (totalUsage.output_tokens ?? 0);

    const warnings: string[] = stopMessage ? [stopMessage] : [];
    if (prepared.invalidTools.length > 0) {
      warnings.push(
        `Agent '${agentType}' references unknown tools that were ignored: ${prepared.invalidTools.join(", ")}`,
      );
    }
    for (const narrowing of prepared.narrowed)
      warnings.push(`Limited to the parent's: ${describeNarrowing(narrowing)}`);

    return {
      agentType,
      finalText,
      messages: finalMessages,
      totalToolUseCount,
      totalDurationMs,
      totalTokens,
      inputTokens: totalUsage.input_tokens ?? 0,
      outputTokens: totalUsage.output_tokens ?? 0,
      turnCount,
      reason,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  });
}
