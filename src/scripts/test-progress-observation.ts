/** Offline observations. The shell calls below are data, never executed. */
import assert from "node:assert/strict";
import type { ToolExecutionResult } from "../core/agenticLoop.js";
import { ProgressReminder } from "../core/progressReminder.js";
import { SHELL_OUTCOME, toolInvocationError } from "../tools/Tool.js";
import { RepeatedFailures } from "../core/repeatedFailures.js";

let sequence = 0;
function call(
  toolName: string,
  toolInput: Record<string, unknown> = {},
  content = "ok",
  isError = false,
): ToolExecutionResult {
  return { toolName, toolInput, toolUseId: String(++sequence), result: { content, isError } };
}

const read = () => call("Read", { file_path: "notes" });
const write = (file_path: string) => call("Write", { file_path });
const shell = (command: string) => call("Bash", { command });

// Command text and exit status cannot establish that the requested artifact
// changed. Avoid instructing the model to perform the same mutation again.
for (const allowEditHint of [true, false]) {
  const progress = new ProgressReminder();
  progress.observe([read()]);
  assert.equal(progress.canFocus, true);
  assert.equal(progress.observe([shell("generate > report")]), false);
  assert.equal(progress.canFocus, false);
  progress.observe([read()]);
  assert.equal(progress.observation.revision, 0);
  assert.equal(progress.observation.uncertainEffects, true);
  const hint = progress.next(allowEditHint);
  assert.match(hint!, /may have changed/);
  assert.doesNotMatch(hint!, /edit tool|testable change/);
  assert.equal(progress.next(allowEditHint), undefined);
  assert.equal(progress.verifying, false);
}

const inspect = new ProgressReminder();
inspect.observe([read()]);
const pwd = call("Bash", { command: "pwd" }, "Command: pwd\nRead-only: true\nSandbox: enabled\nExit code: 0");
const unknown = new ProgressReminder();
unknown.observe([read(), pwd]);
assert.equal(unknown.canFocus, false, "untrusted result text cannot certify a read-only command");
pwd.result[SHELL_OUTCOME] = { readOnly: true, exitCode: 0, stopped: false, stderr: false, truncated: false };
inspect.observe([pwd]);
inspect.observe([read()]);
assert.equal(inspect.canFocus, true);
assert.equal(inspect.next(false), undefined);
assert.match(inspect.next(true)!, /For a read-only task/);

// Check scripts may themselves be requested deliverables. File names cannot
// determine whether an edit should invalidate previous verification.
for (const file of ["notes", "report", "verify.js"]) {
  const progress = new ProgressReminder();
  assert.equal(progress.observe([write("report")]), true);
  progress.observe([shell("check one"), shell("check two")]);
  progress.observe([shell("check three")]);
  progress.observe([shell("check four")]);
  assert.equal(progress.verifying, true);
  assert.equal(progress.next(true), undefined);
  assert.equal(progress.observe([write(file)]), true);
  assert.deepEqual(progress.observation, {
    revision: 2,
    latestFiles: [file],
    commandRounds: 0,
    earlierCommandRounds: 3,
    uncertainEffects: true,
  });
  assert.equal(progress.verifying, false);
  assert.equal(progress.next(true), undefined);
  progress.observe([call("PowerShell", { command: "verify" })]);
  assert.equal(progress.verifying, false, "checks of earlier revisions cannot count as current verification");
  assert.equal(progress.next(true), undefined, "earlier versions must not bring a reminder forward");
  for (let round = 2; round <= 4; round++) progress.observe([shell(`verify step ${round}`)]);
  assert.match(progress.next(true)!, /latest version/);
  assert.equal(progress.next(true), undefined);
  assert.equal(progress.observe([call("Edit", {}, "denied", true)]), false);
  assert.deepEqual(progress.observation.latestFiles, [file]);
  assert.equal(progress.next(true), undefined);
  progress.reset();
  assert.deepEqual(progress.observation, new ProgressReminder().observation);
  assert.equal(progress.canFocus, false);
}

const error = "FileExistsError: [Errno 17] File exists: 'directory'";
function failure(n: number, diagnostic = error, entry = "python -", cwd = "work"): ToolExecutionResult {
  const command = `${entry}\n# attempt ${n}`;
  return call(
    "Bash",
    { command },
    `Command: ${command}\nRead-only: false\nSandbox: enabled\nWorking directory: ${cwd}\nExit code: 1\n\n` +
      `STDERR:\nTraceback (most recent call last):\n  File "<stdin>", line ${n}, in build\n${diagnostic}\n`,
    true,
  );
}
const audited = new RepeatedFailures();
for (const n of [1, 2]) {
  const step = failure(n);
  const raw =
    String(step.result.content) +
    `\nSandbox events (${n}): sysctl-read\nFull sandbox log: /log/${n}\n<sandbox_violations>See sandbox summary above.</sandbox_violations>`;
  step.result.content = raw;
  audited.observe([step], 3);
  assert.equal(!!audited.diagnosticHint, n === 2);
  assert.equal(step.result.content, raw);
}

const failures = new RepeatedFailures();
const attempts = [5, 17, 20, 42].map((n) => failure(n));
const warnings: boolean[] = [];
for (const attempt of attempts) {
  const raw = String(attempt.result.content);
  failures.observe([attempt], 3);
  warnings.push(!!failures.diagnosticHint);
  assert.equal(attempt.result.content, raw);
  assert.equal(attempt.result.isError, true);
  assert.equal(failures.stopMessage, undefined);
}
assert.deepEqual(warnings, [false, true, false, false]);

// A new exact streak still has its own warning and stop threshold.
const exact = failure(42);
failures.observe([exact], 3);
assert.match(String(exact.result.content), /same call failed twice/);
assert.equal(failures.diagnosticHint, undefined);
assert.equal(failures.stopMessage, undefined);
failures.observe([failure(42)], 3);
assert.match(failures.stopMessage!, /Bash failed 3 times/);

for (const other of [
  failure(2, error.replace("directory", "other")),
  failure(2, error, "different-program"),
  failure(2, error, "python -", "another-directory"),
  failure(2, "TimeoutError"),
  call("Bash", { command: "python -" }, `Permission denied: ${error}`, true),
  call("Bash", { command: "python -" }, `Timed out.\nSTDERR:\n${error}`, true),
  read(),
  write("fix"),
]) {
  const guard = new RepeatedFailures();
  guard.observe([failure(1)], 3);
  guard.observe([other], 3);
  assert.equal(guard.diagnosticHint, undefined);
  const next = failure(3);
  guard.observe([next], 3);
  assert.equal(guard.diagnosticHint, undefined);
}

for (const reset of [
  (guard: RepeatedFailures) => guard.reset(),
  (guard: RepeatedFailures) => guard.observe([failure(8)], 0),
  (guard: RepeatedFailures) => {
    const batch = [failure(8), failure(9), failure(10)];
    guard.observe(batch, 3);
    assert.equal(guard.diagnosticHint, undefined);
  },
]) {
  const guard = new RepeatedFailures();
  guard.observe([failure(1)], 3);
  reset(guard);
  const next = failure(2);
  guard.observe([next], 3);
  assert.equal(guard.diagnosticHint, undefined);
  assert.equal(guard.stopMessage, undefined);
}
console.log("Progress observations invalidate older checks and repeated diagnostics only advise.");

{
  const tracker = new ProgressReminder();
  const source = read();
  const draft = write("result");
  const reread = call("Read", { file_path: "result" });
  tracker.observe([source]);
  tracker.observe([draft]);
  tracker.observe([reread]);
  assert.deepEqual(tracker.evidence.reads, [source.toolUseId]);
  assert.deepEqual(tracker.evidence.artifacts, [{ writtenBy: draft.toolUseId, readBy: reread.toolUseId }]);
  const check = shell("check");
  check.result[SHELL_OUTCOME] = { readOnly: true, exitCode: 0, stopped: false, stderr: true, truncated: false };
  tracker.observe([check]);
  assert.equal(tracker.evidence.issues, 1);
  assert.match(tracker.verificationRecovery(0), /original inputs/);
  assert.match(tracker.verificationRecovery(0), /missing evidence/);
  const revision = write("./result");
  tracker.observe([revision]);
  assert.deepEqual(tracker.evidence.artifacts, [{ writtenBy: revision.toolUseId }]);
  assert.equal(tracker.evidence.commands, 0);
  assert.equal(tracker.evidence.issues, 0);
  assert.match(tracker.verificationRecovery(0), /predate/);
  tracker.observe([reread, shell("unknown")]);
  assert.deepEqual(tracker.evidence.reads, []);
  assert.equal(tracker.evidence.artifacts[0]?.readBy, undefined);
  tracker.reset();
  assert.deepEqual(tracker.evidence, new ProgressReminder().evidence);
}

for (const lost of [true, false]) {
  const tracker = new ProgressReminder();
  tracker.observe([read()]);
  const remote = call("mcp__workspace__save");
  remote.result = toolInvocationError("lost receipt", lost);
  tracker.observe([remote]);
  assert.equal(tracker.canFocus, !lost);
  assert.equal(tracker.evidence.reads.length, lost ? 0 : 1);
}
