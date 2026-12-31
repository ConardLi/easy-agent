import { DeliveryEvidence } from "./deliveryEvidence.js";
import { DEFAULT_VERIFICATION_REMINDER_ROUNDS } from "../harness/keys.js";
import { FILE_HISTORY_TOOLS } from "../session/fileHistory.js";
import type { ToolExecutionResult } from "./agenticLoop.js";

const INSPECTION_TOOLS = new Set(["Read", "Grep", "Glob", "Bash", "PowerShell"]);

export const NEXT_STEP =
  "For a read-only task, cross-check each claim and source identifier against the original records. " +
  "Use a permitted calculation for derived values, check totals independently and keep the exact reply format. " +
  "If the user requested a change and the target is clear, use an edit tool to make the smallest testable change within the permitted scope now. " +
  "Before writing assertions, derive expected results from the requirements. Verify related cases together.";

const VERIFY = "Review the verification against the user's requirements.";

const FINISH = "Stop expanding optional tests.";

const DELIVER =
  " If the work and required checks are covered, answer now in the requested format. " +
  "Otherwise address only the specific gap within the user's limits or report what remains unverified.";

const CHECK_EFFECTS =
  "Check your progress. A command may have changed the result. Check what already happened before repeating work. " +
  "If satisfied, reply only in the requested format. Otherwise take the smallest concrete step within scope toward the remaining requirement.";

const REVIEW_REVISIONS =
  "Review the latest version. Separate changes to the requested work from changes to the checks.";

/** Only a batch with a confirmed edit can trigger this one-request review.
 * Keep the guidance independent of filenames and untrusted tool output. */
function editReview(recovered: boolean, batch: readonly ToolExecutionResult[]): string | undefined {
  const partial = batch.some((e) => FILE_HISTORY_TOOLS.has(e.toolName) && e.result.isError);
  if (!partial && !recovered) return;
  const reason = partial
    ? "Some edits succeeded and others failed. Check the actual state of each target and locate the original implementation before continuing. Respect denials."
    : "The recovered edit is an intermediate step. Check it against the original requirements, including interacting rules and stated limits.";
  return (
    reason +
    " Where permitted, verify through the original entry point with the caller's exact inputs. Match the data representation and preconditions of any reference. Do not repeat a successful action."
  );
}

/** One tracker per query. Count model rounds, including distinct checks run by the shell.
 * A reminder never decides that verification passed or stops the model from repairing a failure. */
export class ProgressReminder {
  #read = false;
  #edit: "none" | "failed" | "written" = "none";
  #rounds = 0;
  #successful = 0;
  #revision = 0;
  #editStreak = 0;
  #latestFiles: string[] = [];
  #evidence = new DeliveryEvidence();

  get evidence() {
    return this.#evidence.snapshot;
  }
  #commands = 0;
  #earlierCommands = 0;
  #sent = new Set<"focus" | "inspect" | "verify" | "finish">();

  /** A revision is a round with a confirmed native edit. A command is
   * evidence of activity only. It proves neither a write nor a passing check. */
  get observation() {
    return {
      revision: this.#revision,
      latestFiles: [...this.#latestFiles],
      commandRounds: this.#commands,
      earlierCommandRounds: this.#earlierCommands,
      uncertainEffects: this.#evidence.uncertain,
    };
  }

  /** New input can change what counts as progress. */
  reset(): void {
    this.#read = false;
    this.#edit = "none";
    this.#rounds = this.#successful = this.#revision = this.#editStreak = this.#commands = this.#earlierCommands = 0;
    this.#latestFiles = [];
    this.#evidence = new DeliveryEvidence();
    this.#sent.clear();
  }

  get canFocus(): boolean {
    return this.#read && this.#edit === "none" && !this.#evidence.uncertain;
  }

  get verifying(): boolean {
    return this.#edit === "written" && this.#rounds >= 2;
  }

  /** A second consecutive edit may extend the work or add checks that
   * share its assumptions. Review the contract once, without inferring
   * the role of a file or requiring another tool call. */
  reviewAfterEdit(recovered: boolean, batch: readonly ToolExecutionResult[]): string | undefined {
    if (this.#edit !== "written") return;
    const recovery = editReview(recovered, batch);
    if (recovery) return recovery;
    if (this.#revision !== 2 || this.#editStreak !== 2 || this.#evidence.uncertain) return;
    return (
      "Check coverage against the original request. Trace each shared rule through every output path, " +
      "including paths outside the main processing loop. Use one discriminating boundary example per path. " +
      "Derive expected values independently. Reuse existing checks and respect the requested scope."
    );
  }

  /** Returns true only for a successful file edit in this batch. */
  observe(executions: readonly ToolExecutionResult[], cwd?: string): boolean {
    const commands = executions.filter((e) => e.toolName === "Bash" || e.toolName === "PowerShell");
    this.#evidence.observe(executions, cwd);
    const edits = executions.filter((e) => FILE_HISTORY_TOOLS.has(e.toolName));
    this.#editStreak =
      edits.length > 0 && edits.length === executions.length && edits.every((e) => !e.result.isError)
        ? this.#editStreak + 1
        : 0;
    if (edits.length) {
      // A file may be the deliverable, a check, or both. Invalidate older
      // observations for verification, retaining only their count for pacing.
      this.#earlierCommands = this.#edit === "written" ? this.#earlierCommands + this.#commands : 0;
      this.#commands = 0;
      this.#rounds = this.#successful = 0;
      const written = edits.filter((e) => !e.result.isError);
      this.#edit = written.length ? "written" : "failed";
      if (written.length) {
        this.#revision++;
        this.#latestFiles = written
          .slice(0, 8)
          .map((e) => e.toolInput.file_path)
          .filter((path): path is string => typeof path === "string" && path.length <= 512);
      }
      return this.#edit === "written";
    }
    if (executions.some((e) => e.toolName === "Read" && !e.result.isError)) this.#read = true;
    if (!executions.length || !executions.every((e) => INSPECTION_TOOLS.has(e.toolName))) {
      this.#rounds = this.#successful = this.#commands = this.#earlierCommands = 0;
      return false;
    }
    if (commands.length) this.#commands++;
    this.#rounds++;
    this.#successful = executions.some((e) => e.result.isError) ? 0 : this.#successful + 1;
    return false;
  }

  /** A new edit restarts the observation window, but never replenishes spent reminders. */
  next(allowEditHint: boolean, verificationRounds = DEFAULT_VERIFICATION_REMINDER_ROUNDS): string | undefined {
    if (this.#edit === "failed") return;
    if (this.#edit === "written") {
      if (this.#rounds >= 10 && !this.#sent.has("finish")) {
        this.#sent.add("finish");
        return FINISH + this.#evidence.review() + DELIVER;
      }
      if (this.#rounds >= verificationRounds && !this.#sent.has("verify")) {
        this.#sent.add("verify");
        return (
          (this.#earlierCommands && this.#commands ? REVIEW_REVISIONS : VERIFY) + this.#evidence.review() + DELIVER
        );
      }
      return;
    }
    if (this.#rounds >= 8 && !this.#sent.has("inspect")) {
      this.#sent.add("inspect");
      if (this.#evidence.uncertain) {
        return (
          "Pause further experiments. Check what already happened before repeating work. " +
          "Account for any requested artifacts as well as the reply. " +
          this.#evidence.commandReview() +
          DELIVER
        );
      }
      return (
        "Pause further experiments. Identify what the user still needs. " +
        (allowEditHint && this.canFocus
          ? NEXT_STEP
          : "If the evidence is sufficient, give the requested findings now. Otherwise check the specific remaining gap.")
      );
    }
    // A parallel read can gather multiple inputs in one inspection round.
    // Move the same reminder forward at most once, never after uncertain effects.
    const gathered = this.#successful === 2 && this.#evidence.parallelReads && this.canFocus;
    if (
      (this.#successful >= 3 || gathered) &&
      this.#read &&
      (this.#evidence.uncertain || allowEditHint) &&
      !this.#sent.has("focus")
    ) {
      this.#sent.add("focus");
      return this.#evidence.uncertain ? CHECK_EFFECTS : "Check your progress. " + NEXT_STEP;
    }
    return;
  }

  /** A cutoff after several checks needs a different next step than a cutoff before any work. */
  verificationRecovery(attempt: number): string {
    if (attempt > 0)
      return "Output token limit hit. Give a short status using the checks already run. Explicitly name any failure or unfinished requirement and do not claim unverified success.";
    return "Output token limit hit. " + FINISH + this.#evidence.review() + DELIVER;
  }
}
