import { normalize, resolve } from "node:path";
import { FILE_HISTORY_TOOLS } from "../session/fileHistory.js";
import { EFFECT_UNCERTAIN, SHELL_OUTCOME } from "../tools/Tool.js";
import type { ToolExecutionResult } from "./agenticLoop.js";

const LIMIT = 16;
type Concern = "unconfirmed" | "nonzero" | "diagnostic";

function commandConcern(result: ToolExecutionResult["result"]): Concern | undefined {
  const outcome = result[SHELL_OUTCOME];
  if (!outcome || outcome.stopped || outcome.exitCode === null) return "unconfirmed";
  if (outcome.exitCode !== 0) return "nonzero";
  if (outcome.stderr || result.isError) return "diagnostic";
  return;
}

/** Observations for one user request. A read can be partial. A command exit
 * says nothing about which requirements the command actually checked.
 * Never infer causality from path names, command strings or tool output. */
export class DeliveryEvidence {
  readonly #inputs = new Map<string, string>();
  readonly #artifacts = new Map<string, { writtenBy: string; readBy?: string }>();
  #commands = 0;
  #issues = 0;
  readonly #concerns = new Set<Concern>();
  #cleanBatch = false;
  #clipped = false;
  #parallelReads = false;
  #lostReceipt = false;
  #superseded = false;
  #uncertain = false;

  get uncertain() {
    return this.#uncertain;
  }

  get parallelReads() {
    return this.#parallelReads;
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
    // A clean sibling in the same response cannot be a correction. Track
    // later observations separately, even if they also returned exit zero.
    let clean = true;
    let firstInput: string | undefined;
    this.#parallelReads = false;
    for (const { toolName, toolInput, toolUseId, result } of batch) {
      if (result[EFFECT_UNCERTAIN]) {
        this.#lostReceipt = true;
        this.#invalidate();
      }
      if (toolName === "Bash" || toolName === "PowerShell") {
        const concern = commandConcern(result);
        const clipped = result[SHELL_OUTCOME]?.truncated;
        this.#clipped ||= !!clipped;
        this.#commands++;
        if (concern || clipped) {
          this.#issues++;
          clean = false;
          if (concern) this.#concerns.add(concern);
        }
        this.#cleanBatch = clean;
        // Even a failed command can have changed an earlier result.
        if (!result[SHELL_OUTCOME]?.readOnly) this.#invalidate();
        continue;
      }
      const edit = FILE_HISTORY_TOOLS.has(toolName);
      if (edit) {
        // A change outside the bounded path ledger still invalidates old checks.
        this.#superseded ||= this.#commands > 0;
        this.#commands = this.#issues = 0;
        this.#concerns.clear();
        this.#clipped = false;
        this.#cleanBatch = false;
        clean = true;
      }
      const file = toolInput.file_path;
      if (typeof file !== "string" || !file || file.length > 4096) continue;
      const path = cwd ? resolve(cwd, file) : normalize(file);
      if (edit) {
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
          firstInput ??= path;
          this.#parallelReads ||= firstInput !== path;
          this.#inputs.delete(path);
          if (this.#inputs.size >= LIMIT) this.#inputs.delete(this.#inputs.keys().next().value!);
          this.#inputs.set(path, toolUseId);
        }
      }
    }
  }

  /** Use process receipts, never text, to choose a single bounded suggestion.
   * Even later clean exits may have exercised completely unrelated behavior. */
  commandReview(): string {
    if (this.#lostReceipt || this.#concerns.has("unconfirmed"))
      return "Completion of an action is unconfirmed. Respect denials and establish its effects before any retry.";
    const clipping = this.#clipped ? "Some output was clipped. " : "";
    if (this.#concerns.has("nonzero"))
      return (
        clipping +
        (this.#cleanBatch
          ? "Check whether later clean exits cover the earlier nonzero result. Separate expected rejections, faulty checks and actual defects."
          : "Check whether the nonzero exit was expected. Recompute the example from the requirements to distinguish a faulty check from a real defect. Keep required tests intact.")
      );
    if (this.#concerns.has("diagnostic"))
      return (
        clipping + "Review diagnostics for failures or missing evidence. Warnings alone need not trigger another run."
      );
    if (this.#clipped) return clipping + "Recover only missing evidence if needed. Avoid repeating side effects.";
    if (this.#commands)
      return "Compare actual results with expected outcomes, including required rejection cases. Exit zero alone is inconclusive.";
    return "";
  }

  /** Add only bounded facts to an existing reminder. No extra turn. */
  review(): string {
    const facts: string[] = [];
    if (this.#superseded) facts.push("Earlier commands predate the latest edit.");
    const commands = this.commandReview();
    if (commands) facts.push(commands);
    if (this.#inputs.size && [...this.#artifacts.values()].some((item) => item.readBy))
      facts.push("Cross-check the read-back and any reported figures against the original inputs.");
    return facts.length ? " " + facts.join(" ") : "";
  }
}
