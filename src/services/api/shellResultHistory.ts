import type { MessageParam, ToolUseBlockParam } from "@anthropic-ai/sdk/resources/messages.js";
import { harnessSetting } from "../../harness/active.js";
import { copyMessageSource } from "../../core/messageSources.js";

/** Remove only the built-in shell header's exact echo. A hook may have changed
 * the actual command, and the command itself can span multiple lines. */
function withoutEcho(call: ToolUseBlockParam, text: string): string {
  if (call.name !== "Bash" && call.name !== "PowerShell") return text;
  const input = call.input;
  if (!input || typeof input !== "object" || Array.isArray(input) || !Object.hasOwn(input, "command")) return text;
  const { command, run_in_background } = input as Record<string, unknown>;
  if (typeof command !== "string" || !command) return text;
  // A short, single-line command is a useful label alongside its output.
  // Save space for scripts without changing ordinary diagnostic transcripts.
  if (command.length <= 256 && !/[\r\n]/.test(command)) return text;
  const prefix = `Command: ${command}\n`;
  if (!text.startsWith(prefix)) return text;
  const rest = text.slice(prefix.length);
  const foregroundBash = call.name === "Bash" && run_in_background !== true;
  const header = foregroundBash ? /^Read-only: (?:true|false)\nSandbox: / : /^Sandbox: /;
  return header.test(rest) ? rest : text;
}

/** Only project a complete, unambiguous tool turn. Keep the original block
 * identities for the transcript, tool events and compaction bookkeeping. */
function projectShellResults(message: MessageParam, previous: MessageParam | undefined): MessageParam {
  const blocks = message.content;
  if (
    message.role !== "user" ||
    !Array.isArray(blocks) ||
    previous?.role !== "assistant" ||
    !Array.isArray(previous.content) ||
    !blocks.some((b) => b.type === "tool_result" && typeof b.content === "string" && b.content.startsWith("Command: "))
  )
    return message;

  const calls = new Map<string, ToolUseBlockParam>();
  for (const block of previous.content) {
    if (block.type !== "tool_use") continue;
    if (!block.id || calls.has(block.id)) return message;
    calls.set(block.id, block);
  }
  let content: typeof blocks | undefined;
  for (const [index, block] of blocks.entries()) {
    if (block.type !== "tool_result") continue;
    const call = calls.get(block.tool_use_id);
    if (!call) return message;
    calls.delete(block.tool_use_id);
    if (typeof block.content !== "string") continue;
    const text = withoutEcho(call, block.content);
    if (text === block.content) continue;
    content ??= blocks.slice();
    content[index] = { ...block, content: text };
  }
  if (!content || calls.size) return message;
  return copyMessageSource(message, { ...message, content });
}

/** Preserve message positions for token estimates, summary requests and
 * the SDK's context preview. Pair before filtering any provider-only blocks. */
export function shellRequestView(messages: readonly MessageParam[]): MessageParam[] {
  if (!harnessSetting<boolean>("tools.compactShellResults")) return [...messages];
  return messages.map((message, index) => projectShellResults(message, messages[index - 1]));
}
