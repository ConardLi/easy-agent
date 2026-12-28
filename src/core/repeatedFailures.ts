import { isDeepStrictEqual } from "node:util";
import { appendTextToContent } from "../tools/contentBlocks.js";
import type { ToolExecutionResult } from "./agenticLoop.js";

/** Local to a query. Compare results in request order, never completion order. */
export class RepeatedFailures {
  #last?: Pick<ToolExecutionResult, "toolName" | "toolInput"> & { content: ToolExecutionResult["result"]["content"] };
  #count = 0;
  stopMessage?: string;

  reset(): void {
    this.#last = undefined;
    this.#count = 0;
    this.stopMessage = undefined;
  }

  observe(executions: ToolExecutionResult[], limit: number): void {
    if (!limit) {
      this.reset();
      return;
    }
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
  }
}
