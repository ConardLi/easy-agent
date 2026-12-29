import { FILE_HISTORY_TOOLS } from "../session/fileHistory.js";
import type { ToolExecutionResult } from "./agenticLoop.js";

const INSPECTION_TOOLS = new Set(["Read", "Grep", "Glob", "Bash", "PowerShell"]);

export const NEXT_STEP =
  "For a read-only task, answer from the evidence so far or check the one missing fact. " +
  "If the user requested a change and the target is clear, use an edit tool to make the smallest testable change within the permitted scope now. " +
  "Implement the part you already understand before running more experiments. Verify related cases together.";

const VERIFY =
  "Review the verification so far against the user's requirements. Run any outstanding required checks. " +
  "Inspect their results, including reported differences even if the command exited successfully. " +
  "If they pass and the requested work is complete, answer now. Otherwise address the specific failure or missing requirement.";

const FINISH =
  "Stop expanding optional tests. Distinguish failures of a temporary experiment from a defect in the deliverable. " +
  "Continue only for a concrete unmet requirement, a real failure or a required check. " +
  "Otherwise report the verified result now, including any limitations.";

/** One tracker per query. Count model rounds, including distinct checks run by the shell.
 * A reminder never decides that verification passed or stops the model from repairing a failure. */
export class ProgressReminder {
  #read = false;
  #edit: "none" | "failed" | "written" = "none";
  #rounds = 0;
  #successful = 0;
  #sent = new Set<"focus" | "inspect" | "verify" | "finish">();

  get canFocus(): boolean {
    return this.#read && this.#edit === "none";
  }

  get verifying(): boolean {
    return this.#edit === "written" && this.#rounds >= 2;
  }

  /** Returns true only for a successful file edit in this batch. */
  observe(executions: readonly ToolExecutionResult[]): boolean {
    const edits = executions.filter((e) => FILE_HISTORY_TOOLS.has(e.toolName));
    if (edits.length) {
      this.#rounds = this.#successful = 0;
      this.#edit = edits.some((e) => !e.result.isError) ? "written" : "failed";
      return this.#edit === "written";
    }
    if (executions.some((e) => e.toolName === "Read" && !e.result.isError)) this.#read = true;
    if (!executions.length || !executions.every((e) => INSPECTION_TOOLS.has(e.toolName))) {
      this.#rounds = this.#successful = 0;
      return false;
    }
    this.#rounds++;
    this.#successful = executions.some((e) => e.result.isError) ? 0 : this.#successful + 1;
    return false;
  }

  /** A new edit restarts the observation window, but never replenishes spent reminders. */
  next(allowEditHint: boolean): string | undefined {
    if (this.#edit === "failed") return;
    if (this.#edit === "written") {
      if (this.#rounds >= 10 && !this.#sent.has("finish")) {
        this.#sent.add("finish");
        return FINISH;
      }
      if (this.#rounds >= 4 && !this.#sent.has("verify")) {
        this.#sent.add("verify");
        return VERIFY;
      }
      return;
    }
    if (this.#rounds >= 8 && !this.#sent.has("inspect")) {
      this.#sent.add("inspect");
      return (
        "Pause further experiments. Identify what the user still needs. " +
        (allowEditHint && this.canFocus
          ? NEXT_STEP
          : "If the evidence is sufficient, give the requested findings now. Otherwise check the specific remaining gap.")
      );
    }
    if (this.#successful >= 3 && this.canFocus && allowEditHint && !this.#sent.has("focus")) {
      this.#sent.add("focus");
      return "Check your progress. " + NEXT_STEP;
    }
    return;
  }

  /** A cutoff after several checks needs a different next step than a cutoff before any work. */
  verificationRecovery(attempt: number): string {
    if (attempt > 0)
      return "Output token limit hit. Give a short status using the checks already run. Explicitly name any failure or unfinished requirement and do not claim unverified success.";
    return "Output token limit hit. " + FINISH;
  }
}
