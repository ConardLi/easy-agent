import { normalize, resolve } from "node:path";
import { FILE_HISTORY_TOOLS } from "../session/fileHistory.js";
import { EFFECT_UNCERTAIN, SHELL_OUTCOME } from "../tools/Tool.js";
import type { ToolExecutionResult } from "./agenticLoop.js";

const LIMIT = 16;

/** Observations for one user request. A read can be partial. A command exit
 * says nothing about which requirements the command actually checked.
 * Never infer causality from path names, command strings or tool output. */
export class DeliveryEvidence {
  readonly #inputs = new Map<string, string>();
  readonly #artifacts = new Map<string, { writtenBy: string; readBy?: string }>();
  #commands = 0;
  #issues = 0;
  #superseded = false;
  #uncertain = false;

  get uncertain() {
    return this.#uncertain;
  }

  get snapshot() {
    return {
      reads: [...this.#inputs.values()],
      artifacts: [...this.#artifacts.values()].map((item) => ({ ...item })),
      commands: this.#commands,
      issues: this.#issues,
      superseded: this.#superseded,
      uncertain: this.#uncertain,
    };
  }

  #invalidate(): void {
    this.#uncertain = true;
    this.#inputs.clear();
    for (const item of this.#artifacts.values()) delete item.readBy;
  }

  observe(batch: readonly ToolExecutionResult[], cwd?: string): void {
    for (const { toolName, toolInput, toolUseId, result } of batch) {
      if (result[EFFECT_UNCERTAIN]) this.#invalidate();
      if (toolName === "Bash" || toolName === "PowerShell") {
        const outcome = result[SHELL_OUTCOME];
        this.#commands++;
        if (
          !outcome ||
          outcome.exitCode !== 0 ||
          outcome.stopped ||
          outcome.stderr ||
          outcome.truncated ||
          result.isError
        )
          this.#issues++;
        // Even a failed command can have changed an earlier result.
        if (!outcome?.readOnly) this.#invalidate();
        continue;
      }
      const file = toolInput.file_path;
      if (typeof file !== "string" || !file || file.length > 4096) continue;
      const path = cwd ? resolve(cwd, file) : normalize(file);
      if (FILE_HISTORY_TOOLS.has(toolName)) {
        this.#superseded ||= this.#commands > 0;
        this.#commands = this.#issues = 0;
        this.#inputs.delete(path);
        this.#artifacts.delete(path);
        if (!result.isError) {
          if (this.#artifacts.size >= LIMIT) this.#artifacts.delete(this.#artifacts.keys().next().value!);
          this.#artifacts.set(path, { writtenBy: toolUseId });
        }
      } else if (toolName === "Read" && !result.isError) {
        const item = this.#artifacts.get(path);
        if (item) item.readBy = toolUseId;
        else {
          this.#inputs.delete(path);
          if (this.#inputs.size >= LIMIT) this.#inputs.delete(this.#inputs.keys().next().value!);
          this.#inputs.set(path, toolUseId);
        }
      }
    }
  }

  /** Add only bounded facts to an existing reminder. No extra turn. */
  review(): string {
    if (!this.#artifacts.size) return "";
    const facts: string[] = [];
    if (this.#superseded) facts.push("Earlier commands predate the latest edit.");
    if (this.#issues) facts.push("Some command results need review for failures or missing evidence.");
    if (this.#inputs.size && [...this.#artifacts.values()].some((item) => item.readBy))
      facts.push(
        "Compare the read-back with the original inputs. Reading the result alone cannot establish correctness.",
      );
    return facts.length ? " " + facts.join(" ") : "";
  }
}
