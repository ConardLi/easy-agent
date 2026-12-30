/**
 * Drive successive user turns through one isolated RPC process. The CLI's
 * print mode always opens a fresh session, even if given --resume.
 */
import type { Writable } from "node:stream";
import { type EffectiveModelMetadata, usageCostUsd } from "../../config/modelMetadata.js";
import { JsonRpcError, JsonRpcPeer } from "../../jsonrpc/peer.js";
import type { SessionEvent, TurnResult, Usage } from "../../sdk/types.js";
import { type ControlledProcessOptions, runControlledProcess } from "../../utils/controlledProcess.js";
import type { EvalTask } from "./tasks.js";

interface DialogueOptions extends Omit<ControlledProcessOptions, "stdin"> {
  task: EvalTask;
  model: string;
  permissionMode: "auto" | "bypass";
  pricing?: EffectiveModelMetadata["pricing"];
}

/** Emit the same public envelopes as print mode, plus the delivered user inputs. */
export async function runDialogue(options: DialogueOptions) {
  const { task, model, permissionMode, pricing, onStdout, ...processOptions } = options;
  // Startup and every submission share the outer watchdog's budget.
  const deadline = performance.now() + options.timeoutMs;
  let timedOut = false;
  let input: Writable;
  let sessionId = "";
  let turn = 0;
  let answer = "";
  let error = "";
  let toolTurns = 0;
  const endedTurns: string[] = [];
  const reportedTurns: string[] = [];
  let measured = false;
  let usage: Usage | undefined;
  let harness: { name: string; hash: string } | undefined;
  const bypass = permissionMode === "bypass";
  const emit = (fields: Record<string, unknown>) =>
    onStdout?.(`${JSON.stringify({ ...fields, session_id: sessionId, turn, schema_version: 1 })}\n`);
  const peer = new JsonRpcPeer({
    send: (line) => input.write(`${line}\n`),
    handleRequest: async () => {
      throw new JsonRpcError(-32601, "Unexpected RPC request");
    },
    logError: (message) => {
      error = message;
    },
    handleNotification: async (method, params) => {
      if (method !== "session/event") return;
      const event = params as SessionEvent;
      if (event.sessionId !== sessionId) return;
      switch (event.type) {
        case "assistant_message": {
          const { content } = event.message;
          answer =
            typeof content === "string"
              ? content
              : content.map((part) => (part.type === "text" ? part.text : "")).join("");
          emit({ type: "assistant", message: event.message });
          break;
        }
        case "tool_results":
          answer = "";
          emit({ type: "user", message: event.message });
          break;
        case "usage_changed":
          // The SDK already accumulates prior turns. Do not sum snapshots.
          usage = event.usage.total;
          break;
        case "turn_completed":
          endedTurns.push(event.turnId);
          toolTurns += event.toolTurns ?? 0;
          break;
        case "request_opened": {
          const req = event.request;
          // Match the headless policy for a temporary, trusted fixture.
          const response =
            req.kind === "plan_approval"
              ? { decision: "approve" }
              : { decision: req.kind === "permission" && req.toolName !== "ConnectModel" ? "allow_once" : "deny" };
          if (bypass) await call("session/respond", { sessionId, requestId: req.id, response });
          break;
        }
        case "error":
          error = event.message;
          break;
      }
    },
  });
  const call = (method: string, params: Record<string, unknown> = {}) => peer.request(method, params).response;
  // A single submission can approve a plan and run its implementation. Only
  // turns that actually started have a corresponding completion event.
  function recordSubmission(result: TurnResult): TurnResult {
    if (result.turnId !== null) reportedTurns.push(result.turnId);
    let last = result;
    for (const next of result.followUps ?? []) last = recordSubmission(next);
    return last;
  }
  async function converse() {
    let reason: TurnResult["reason"];
    try {
      await call("initialize", { protocolVersion: 1, interactions: bypass ? ["permission", "plan_approval"] : [] });
      const { name, hash } = (await call("runtime/harness")) as { name: string; hash: string };
      harness = { name, hash };
      const opened = (await call("session/create", {
        model,
        permissionMode: bypass ? "default" : "auto",
        autoTitle: false,
        persist: true,
      })) as { sessionId: string };
      sessionId = opened.sessionId;
      emit({ type: "system", subtype: "init", model });
      for (const prompt of [task.prompt, ...(task.followUps ?? [])]) {
        const timeoutMs = Math.floor(deadline - performance.now());
        if (timeoutMs <= 0) {
          timedOut = true;
          reason = "aborted";
          error = "The task deadline expired before the next input.";
          break;
        }
        turn++;
        answer = "";
        error = "";
        emit({ type: "user", message: { role: "user", content: prompt } });
        measured = false;
        const submission = (await call("session/send", { sessionId, input: prompt, timeoutMs })) as TurnResult;
        const completed = recordSubmission(submission);
        measured =
          reportedTurns.length > 0 &&
          endedTurns.length === reportedTurns.length &&
          reportedTurns.every((id, index) => id === endedTurns[index]);
        timedOut = completed.timedOut === true;
        reason = completed.reason;
        if (reason !== "completed") {
          error ||= completed.stopMessage ?? reason ?? "No model turn completed";
          break;
        }
        if (!measured) {
          error = "The RPC turn completion events do not match the submitted turns.";
          break;
        }
      }
      await call("session/close", { sessionId });
      await call("shutdown");
    } catch (e) {
      reason = undefined;
      error = (e as Error).message;
    } finally {
      input.end();
    }
    measured &&= endedTurns.length === reportedTurns.length;
    const ok = reason === "completed" && measured;
    emit({
      type: "result",
      subtype: ok ? "success" : reason === "max_turns" ? "error_max_turns" : "error_during_execution",
      is_error: !ok,
      ...(timedOut ? { timed_out: true } : {}),
      result: ok ? answer : error,
      // A timeout can interrupt a turn after a tool call but before its final counters arrive.
      num_turns: measured ? toolTurns : undefined,
      usage: measured ? usage : undefined,
      total_cost_usd: measured && usage ? usageCostUsd(usage, pricing) : null,
      harness,
    });
  }

  let conversation: Promise<void> | undefined;
  let pending = "";
  const run = await runControlledProcess({
    ...processOptions,
    args: [...options.args, "--rpc", "--max-turns", String(task.maxTurns)],
    stdin(pipe) {
      input = pipe;
      conversation = converse();
    },
    onStdout(chunk) {
      const messages = (pending + chunk).split("\n");
      pending = messages.pop() ?? "";
      for (const line of messages) void peer.receive(line);
    },
  });
  peer.rejectPending(new JsonRpcError(-32000, "RPC process closed before the session finished"));
  await conversation;
  return run;
}
