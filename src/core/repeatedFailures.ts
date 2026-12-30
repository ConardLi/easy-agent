import { isDeepStrictEqual } from "node:util";
import { appendTextToContent } from "../tools/contentBlocks.js";
import type { ToolExecutionResult } from "./agenticLoop.js";

// A script can change on every attempt while the same step keeps failing.
// Use the command's entry line and a concrete stderr diagnostic, ignoring
// stack frames (and their line numbers). Keep resource names and error codes.
// Unknown result formats, timeouts and permission denials have no signal.
function shellDiagnostic({ toolName, toolInput, result }: ToolExecutionResult): string | undefined {
  if (!result.isError || (toolName !== "Bash" && toolName !== "PowerShell")) return;
  const { command } = toolInput;
  const { content } = result;
  if (typeof command !== "string" || typeof content !== "string" || !content.startsWith(`Command: ${command}\n`))
    return;
  const entry = command.split("\n", 1)[0]?.trim();
  if (!entry || entry.length > 256) return;
  const output = content.slice("Command: ".length + command.length);
  const header =
    /^\n(?:Read-only: (?:true|false)\n)?Sandbox: .+\n(?:Working directory: (.+)\n)?Exit code: ([1-9]\d*)\n/.exec(
      output.slice(0, 1024),
    );
  if (!header || !output.includes("\nSTDERR:\n")) return;
  // The sandbox may append an audit trailer for ordinary system probes.
  // Compare the actual error, leaving the full report intact on the result.
  const suffix =
    /\nSandbox events \(\d+\): [^\n]+\nFull sandbox log: [^\n]+\n<sandbox_violations>See sandbox summary above\.<\/sandbox_violations>$/;
  const tail = output.trimEnd().replace(suffix, "").trimEnd();
  const last = tail.slice(tail.lastIndexOf("\n") + 1);
  if (last.length > 512 || !/^[\w.]+(?:Error|Exception):\s+\S/.test(last)) return;
  return JSON.stringify([toolName, entry, header[1], header[2], last]);
}

/** Local to a query. Compare results in request order, never completion order. */
export class RepeatedFailures {
  #last?: Pick<ToolExecutionResult, "toolName" | "toolInput"> & { content: ToolExecutionResult["result"]["content"] };
  #count = 0;
  #diagnostic?: { key: string; warned: boolean };
  diagnosticHint?: string;
  stopMessage?: string;

  reset(): void {
    this.#last = undefined;
    this.#count = 0;
    this.#diagnostic = undefined;
    this.diagnosticHint = undefined;
    this.stopMessage = undefined;
  }

  observe(executions: ToolExecutionResult[], limit: number): void {
    if (!limit) {
      this.reset();
      return;
    }
    // Only compare single-call rounds. A sibling may have fixed the problem.
    // Take the diagnostic before any warning changes the result.
    this.diagnosticHint = undefined;
    const previous = this.#diagnostic;
    const key = executions.length === 1 ? shellDiagnostic(executions[0]!) : undefined;
    // A model issuing parallel calls cannot see a warning until the next
    // request. Always give it that chance to change course.
    let warned = this.#count >= 2;
    for (const execution of executions) {
      const { toolName, toolInput, result } = execution;
      if (!result.isError) {
        this.reset();
        warned = false;
        continue;
      }
      const current = { toolName, toolInput, content: result.content };
      if (!isDeepStrictEqual(current, this.#last)) {
        this.reset();
        warned = false;
        this.#last = current;
      }
      ++this.#count;
      if (this.#count === 2) {
        result.content = appendTextToContent(
          result.content,
          "\n\nThe same call failed twice. Try a different approach within the allowed scope, or explain the blocker. Do not repeat this call.",
        );
      } else if (warned && this.#count >= limit) {
        this.stopMessage = `Stopped because ${toolName} failed ${this.#count} times in a row with the same input and error. Resolve the blocker or suggest another approach to continue.`;
        result.content = appendTextToContent(result.content, "\n\n" + this.stopMessage);
      }
    }

    // This signal can only suggest a change of approach. The exact guard
    // above alone owns the stop counter, even across a long series of errors.
    if (!key) {
      this.#diagnostic = undefined;
      return;
    }
    const repeated = previous?.key === key;
    this.#diagnostic = { key, warned: repeated || this.#count >= 2 };
    if (repeated && !previous.warned && this.#count === 1) {
      this.diagnosticHint =
        "The same diagnostic recurred. Check whether it came from the setup, a check, or the requested work. " +
        "If expected, use it as evidence. Otherwise address the failing step before running another variation.";
    }
  }
}
