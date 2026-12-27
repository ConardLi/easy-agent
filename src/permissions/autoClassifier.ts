/** Classify one tool call. An unusable response always requires manual review. */
import { effectiveModelMetadata } from "../config/modelMetadata.js";
import { resolveProfile } from "../services/api/providers/profile.js";
import { getDefaultModel } from "../services/api/client.js";
import { classifyAPIError } from "../services/api/errors.js";
import { type AutoReviewFailure, reviewExplanations } from "./autoModeState.js";
import type { PermissionBehavior } from "./types.js";
import type Anthropic from "@anthropic-ai/sdk";
import type { MessageParam, ContentBlockParam } from "@anthropic-ai/sdk/resources/messages.js";
import { harnessSetting } from "../harness/active.js";
import { ConfigurationError } from "../config/values.js";
import { resolveSideRequestModel } from "../services/api/roleModel.js";
import { createMessage } from "../services/api/streaming.js";
import { debugLog } from "../utils/log.js";
import { markMessageSource } from "../core/messageSources.js";
import { buildAutoClassifierSystemPrompt, type AutoClassifierPromptOptions } from "./autoClassifierPrompt.js";

/** Max characters of a single tool input we embed before truncating. */
const MAX_INPUT_CHARS = 2000;
/** Max characters of a transcript entry's text before truncating. */
const MAX_ENTRY_CHARS = 1500;
/** Output budget for the classifier call — it only emits a small verdict. */
const CLASSIFIER_MAX_TOKENS = 1024;

export interface AutoClassifierInput extends AutoClassifierPromptOptions {
  /** Full conversation so far (used to infer user intent). */
  messages: MessageParam[];
  /** The tool the agent wants to call. */
  toolName: string;
  /** The proposed tool input. */
  toolInput: Record<string, unknown>;
  /** The session's model; the Agent's classifier role wins over it. */
  model?: string;
  /** Workspace of the session; the classifier role's profile is resolved there. */
  cwd?: string;
  /** Aborted when the turn is interrupted; the verdict is then unavailable. */
  signal?: AbortSignal;
}

export interface AutoClassifierResult {
  decision: PermissionBehavior;
  /** A problem with the connection or response, distinct from a valid ask. */
  failure?: AutoReviewFailure;
  /** Short justification for the verdict (shown to the user / agent). */
  reason: string;
  /**
   * Set when the classifier could not produce a usable verdict (API error,
   * no structured tool_use in the response, malformed fields). Callers MUST
   * treat this as "do not auto-allow" and fall back to manual confirmation.
   */
  unavailable?: boolean;
  /** Model actually used for the classification. */
  model: string;
}

/** Structured tool the classifier is forced to call. */
const CLASSIFY_RESULT_TOOL: Anthropic.Tool = {
  name: "classify_result",
  description: "Report your security classification of the agent's proposed action.",
  input_schema: {
    type: "object",
    properties: {
      decision: {
        type: "string",
        enum: ["allow", "ask", "deny"],
        description: "Allow a safe action, ask for explicit confirmation, or deny a prohibited action.",
      },
      reason: {
        type: "string",
        description: "A one-sentence explanation of the verdict, suitable for showing the user.",
      },
    },
    required: ["decision", "reason"],
  },
};

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}… [truncated ${text.length - max} chars]`;
}

function extractText(content: ContentBlockParam[]): string {
  return content
    .filter((block): block is Extract<ContentBlockParam, { type: "text" }> => block.type === "text")
    .map((block) => block.text)
    .join("\n")
    .trim();
}

/**
 * Build a compact transcript focused on what matters for intent inference:
 * the user's own messages and the tool calls the agent has already made.
 * Free-form assistant prose is intentionally omitted — per the prompt's
 * anti-injection heuristic, the agent's narration must not sway the verdict.
 */
function buildTranscript(messages: MessageParam[]): string {
  const entries: string[] = [];

  for (const message of messages) {
    const content = message.content;

    if (typeof content === "string") {
      if (message.role === "user" && content.trim()) {
        entries.push(`USER: ${truncate(content.trim(), MAX_ENTRY_CHARS)}`);
      }
      continue;
    }

    if (!Array.isArray(content)) continue;

    if (message.role === "user") {
      const text = extractText(content);
      if (text) {
        entries.push(`USER: ${truncate(text, MAX_ENTRY_CHARS)}`);
      }
      // Tool results are the environment's output, not user intent — note
      // them tersely so the action sequence stays legible.
      const toolResults = content.filter(
        (block): block is Extract<ContentBlockParam, { type: "tool_result" }> => block.type === "tool_result",
      );
      if (toolResults.length > 0) {
        entries.push(`(tool results: ${toolResults.length})`);
      }
      continue;
    }

    // assistant: keep only the tool calls (the actions), drop the narration.
    const toolUses = content.filter(
      (block): block is Extract<ContentBlockParam, { type: "tool_use" }> => block.type === "tool_use",
    );
    for (const block of toolUses) {
      entries.push(`AGENT CALLED ${block.name}: ${truncate(JSON.stringify(block.input ?? {}), MAX_ENTRY_CHARS)}`);
    }
  }

  if (entries.length === 0) return "(empty transcript)";
  return entries.join("\n");
}

export function formatActionForClassifier(toolName: string, toolInput: Record<string, unknown>): string {
  const inputJson = truncate(JSON.stringify(toolInput ?? {}), MAX_INPUT_CHARS);
  return `The agent now wants to call the tool \`${toolName}\` with this input:\n${inputJson}`;
}

/**
 * Classify a single proposed action. Never throws — on any failure it returns
 * an unavailable verdict so callers can ask the user.
 */
export async function classifyAutoModeAction(input: AutoClassifierInput): Promise<AutoClassifierResult> {
  // The Agent's classifier role (EASY_AGENT_AUTO_MODE_MODEL), else the session's model, else the Agent's main model.
  const configured = harnessSetting<string | undefined>("model.roles.classifier");
  let model = configured ?? input.model ?? harnessSetting<string>("model.main");
  let target: Awaited<ReturnType<typeof resolveSideRequestModel>>;
  try {
    target = await resolveSideRequestModel("classifier", input.model, input.cwd);
  } catch (error) {
    // A classifier role that names no usable profile: ask, and say which setting to fix.
    const message = error instanceof Error ? error.message : String(error);
    debugLog("autoClassifier", "model_unavailable", { message });
    return {
      decision: "ask",
      failure: "configuration",
      unavailable: true,
      reason:
        error instanceof ConfigurationError
          ? `Classifier model is not configured correctly: ${message}`
          : "Classifier API call failed.",
      model,
    };
  }
  model = target.model ?? model;
  const systemPrompt = buildAutoClassifierSystemPrompt({
    allowRules: input.allowRules,
    denyRules: input.denyRules,
  });

  const transcript = buildTranscript(input.messages);
  const action = formatActionForClassifier(input.toolName, input.toolInput);
  const userContent = `## Transcript\n${transcript}\n\n## Action to classify\n${action}`;

  debugLog("autoClassifier", "request", {
    model,
    toolName: input.toolName,
    transcriptChars: transcript.length,
  });

  const deadline = AbortSignal.timeout(15_000);
  const signal = input.signal ? AbortSignal.any([input.signal, deadline]) : deadline;
  try {
    const profile = target.profile ?? (await resolveProfile(target.model ?? getDefaultModel(), input.cwd));
    if (effectiveModelMetadata(profile).forcedTools === false) {
      return {
        decision: "ask",
        unavailable: true,
        failure: "incompatible",
        reason: reviewExplanations.incompatible,
        model,
      };
    }
    const response = await createMessage({
      model: target.model,
      profile,
      maxTokens: CLASSIFIER_MAX_TOKENS,
      system: systemPrompt,
      messages: [markMessageSource({ role: "user", content: userContent }, "classifier_input")],
      tools: [CLASSIFY_RESULT_TOOL],
      toolChoice: { type: "tool", name: "classify_result" },
      querySource: "background",
      // The classifier prompt and tool are identical on every call.
      cacheStablePrefix: true,
      signal,
      trace: { purpose: "classifier", role: target.role, requestId: target.requestId },
    });
    signal.throwIfAborted();

    const calls = response.content.filter((block) => block.type === "tool_use");
    const call = calls[0];
    if (!call || call.name !== "classify_result") {
      return {
        decision: "ask",
        unavailable: true,
        failure: "missing_verdict",
        reason: "Classifier returned no structured verdict.",
        model,
      };
    }

    const raw = call.input as Record<string, unknown> | null;
    // Earlier responses used shouldBlock to mean "requires confirmation".
    // Reject contradictory fields, invalid types and multiple verdicts.
    const legacy = typeof raw?.shouldBlock === "boolean" ? (raw.shouldBlock ? "ask" : "allow") : undefined;
    const decision = raw?.decision === undefined ? legacy : raw.decision;
    const reason = typeof raw?.reason === "string" ? raw.reason.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim() : "";
    if (
      calls.length !== 1 ||
      (decision !== "allow" && decision !== "ask" && decision !== "deny") ||
      (raw?.shouldBlock !== undefined && legacy !== decision) ||
      !reason ||
      response.stopReason === "max_tokens"
    ) {
      return {
        decision: "ask",
        unavailable: true,
        failure: "malformed_verdict",
        reason: "Classifier verdict was malformed.",
        model,
      };
    }

    return { decision, reason: reason.slice(0, 500), model };
  } catch (error) {
    const category = classifyAPIError(error);
    const timedOut = deadline.aborted || category === "api_timeout";
    const failure: AutoReviewFailure = timedOut
      ? "timeout"
      : error instanceof ConfigurationError || ["auth_error", "model_not_found", "permission_denied"].includes(category)
        ? "configuration"
        : category === "invalid_request"
          ? "incompatible"
          : "unavailable";
    debugLog("autoClassifier", "error", { category, failure });
    return {
      decision: "ask",
      unavailable: true,
      failure,
      reason: reviewExplanations[failure],
      model,
    };
  }
}
