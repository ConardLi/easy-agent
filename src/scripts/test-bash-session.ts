/**
 * Bash keeps a session's working directory, runs commands in the background,
 * and returns what a stopped or long command printed.
 *
 * - Working directory: `cd` carries over to the next call; a directory
 *   outside the allowed roots, or one that was removed, sends the next
 *   command back to the project root with a note; a stopped command does not
 *   move it; `tools.config.Bash.persistCwd: false` turns it off; a sub-agent
 *   keeps its own directory.
 * - Background: `run_in_background` returns an id at once; BashOutput reads
 *   new output and the status; KillBash stops the command and the processes
 *   it started; closing the session stops what still runs. Without a session,
 *   or with `tools.config.Bash.background: false`, it is refused.
 * - Output: a timeout returns the output printed until then; long output
 *   keeps its beginning and end and names a file with the whole output; a
 *   timeout above `maxTimeoutMs` is lowered with a note.
 *
 * Run: node --import tsx src/scripts/test-bash-session.ts
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "easy-agent-bash-session-")));
const home = path.join(root, "home");
const cwd = path.join(root, "project");
await Promise.all([mkdir(path.join(home, ".easy-agent"), { recursive: true }), mkdir(cwd, { recursive: true })]);
for (const key of Object.keys(process.env)) {
  if (/^(?:ANTHROPIC_|EASY_AGENT_)/.test(key)) delete process.env[key];
}
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.EASY_AGENT_DISABLE_HOOKS = "1";
process.chdir(cwd);

const { createAnthropicFixture, fixtureProfile } = await import("./fixtures/anthropicFixture.js");
const { resolveHarnessFromInputs } = await import("../harness/resolve.js");
const { withHarness } = await import("../harness/active.js");
const { toolConfigProblems } = await import("../harness/selection.js");
const { resetSettingsCache } = await import("../config/sources.js");
const { createAgentRuntime } = await import("../sdk/index.js");
const { bashTool } = await import("../tools/bashTool.js");
const { bashOutputTool, killBashTool } = await import("../tools/backgroundShellTools.js");
const { ShellSession } = await import("../tools/shellSession.js");
const { SessionControl } = await import("../core/sessionControl.js");
const { TurnDeadline } = await import("../core/turnDeadline.js");
const tool = await import("../tools/Tool.js");
type Shell = InstanceType<typeof ShellSession>;
type ToolResult = Awaited<ReturnType<typeof bashTool.call>>;

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

const resolveSpec = (spec: Record<string, unknown>) =>
  resolveHarnessFromInputs({
    layers: [{ source: "user", path: null, raw: { harnesses: { a: spec } } }],
    workspaceTrusted: true,
    env: {},
    name: "a",
  });
const builtIn = resolveSpec({});
const withBash = (config: Record<string, unknown>) => resolveSpec({ tools: { config: { Bash: config } } });

const text = (result: ToolResult) =>
  typeof result.content === "string" ? result.content : JSON.stringify(result.content);
const run = (input: Record<string, unknown>, shell?: Shell, harness = builtIn) =>
  withHarness(harness, () => bashTool.call(input, { cwd, ...(shell ? { shell } : {}) }));
async function ok(input: Record<string, unknown>, shell?: Shell, harness = builtIn): Promise<string> {
  const result = await run(input, shell, harness);
  assert.notEqual(result.isError, true, `no error: ${text(result).slice(0, 400)}`);
  return text(result);
}
/** The directory a `pwd` call printed. */
async function pwd(shell?: Shell, harness = builtIn): Promise<string> {
  const output = await ok({ command: "pwd -P" }, shell, harness);
  return /STDOUT:\n(.*)\n?/.exec(output)?.[1]?.trim() ?? "";
}
const outputOf = (shell: Shell, id: string) => bashOutputTool.call({ shell_id: id }, { cwd, shell });
async function waitFor(condition: () => Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${what}`);
}
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

await check("both tool descriptions explain exit status and respect limits on temporary files", () => {
  for (const description of [bashTool.description, bashTool.compactHelp!.description]) {
    assert.match(description, /Exit 0 can mask earlier failures/);
    assert.match(description, /Only if the user allows temporary files, use mktemp -d under \$TMPDIR/);
    assert.match(description, /Otherwise work in memory/);
  }
});

await check("a clean exit reports only process status and output without certifying each step", async () => {
  for (const command of [
    "false; echo success",
    "printf 'HTTP 403 Forbidden\\n'; true",
    "echo 'error count: 0'",
    "printf 'first OK\\nsecond failed\\n' | cat",
  ]) {
    const output = await ok({ command });
    assert.match(output, /Exit code: 0\n\nSTDOUT:/);
    assert.doesNotMatch(output, /Goal unverified|Review stderr|Execution failed/);
  }
});

await check("stderr on exit zero calls for review without inferring failure from command output", async () => {
  for (const diagnostic of ["progress: 100%", "permission denied", "warning: 0 errors"]) {
    const output = await ok({ command: "echo '" + diagnostic + "' >&2; echo last-step" });
    assert.match(output, /Exit code: 0\nReview stderr for earlier steps/);
    assert.match(output, /STDOUT:\nlast-step\n/);
    assert.ok(output.endsWith("STDERR:\n" + diagnostic + "\n"));
    assert.doesNotMatch(output, /Execution failed/);
  }
  const denied = await run({ command: "echo 'Permission denied' >&2; exit 13" });
  assert.equal(denied.isError, true);
  assert.match(text(denied), /Exit code: 13\nExecution failed/);
  assert.doesNotMatch(text(denied), /despite exit 0/);
  assert.match(text(denied), /STDERR:\nPermission denied/);
});
await check("only a denied write to the shared temp directory suggests a sandbox scratch location", async () => {
  const { summarizeSandboxEvents } = await import("../sandbox/violations.js");
  for (const event of ["deny(1) file-write-create /private/tmp/output", "deny file-write-data /tmp/output"]) {
    const summary = summarizeSandboxEvents(event);
    assert.match(summary, /Only if the user allows temporary files, use mktemp -d under \$TMPDIR/);
    assert.match(summary, /old file.*Do not run it.*&&/);
    assert.doesNotMatch(summary, /writable workspace/);
  }
  assert.doesNotMatch(summarizeSandboxEvents("deny file-read-data /tmp/report"), /TMPDIR/);
  assert.doesNotMatch(summarizeSandboxEvents("deny file-write-create /tmp-elsewhere/report"), /TMPDIR/);
});

await check("recursive directory cleanup is checked before starting foreground or background work", async () => {
  const { unsafeDirectoryCleanup } = await import("../tools/shellCleanup.js");
  for (const command of [
    'cd "$(mktemp -d)" && pwd; cd /; rm -rf "$OLDPWD"',
    'true && command /bin/rm -f -R -- "${PWD}/"',
    "echo ok\nrm --recursive ${OLDPWD}/*",
    'rm -r -- "$PWD" another',
    'rm -fr "${OLDPWD}"/.',
  ])
    assert.equal(unsafeDirectoryCleanup(command), true, command);
  for (const command of [
    "rm -rf scratch",
    'rm -rf "$PWD/build"',
    "rm -rf '$OLDPWD'",
    'rm -f "$OLDPWD"',
    'rm -- -rf "$PWD"',
    'echo "rm -rf $OLDPWD"',
    'printf "ok" # rm -rf "$OLDPWD"',
  ])
    assert.equal(unsafeDirectoryCleanup(command), false, command);
  // The cleanup is unreachable even if this check fails. Never run a removal.
  for (const run_in_background of [false, true]) {
    const result = await run({ command: 'exit 0; rm -rf "$OLDPWD"', run_in_background });
    assert.equal(result.isError, true);
    assert.match(text(result), /Command not executed.*OLDPWD/);
  }
});

const completed = {
  reason: "completed" as const,
  signal: null,
  exitCode: 0,
  stderr: "",
  stderrTruncated: false,
  stdoutTruncated: false,
};
await check("only trusted, probe-only audits on clean runs are separate from stderr", async () => {
  const { shellDiagnostics, formatShellRun } = await import("../tools/shellExecution.js");
  const events = [
    "\n<sandbox_violations>",
    "zsh(40) deny(1) sysctl-read kern.iossupportversion",
    "zsh(40) deny(1) system-info vfs.disk-space",
    "python3.12(41) deny(1) system-info vfs.disk-space",
    "</sandbox_violations>",
  ].join("\n");
  const shell = new ShellSession();
  const { stderr, audit } = shellDiagnostics(completed, events, shell);
  assert.equal(stderr, "");
  assert.ok(audit);
  assert.match(
    audit,
    /Sandbox denied system probes: sysctl-read kern\.iossupportversion ×1, system-info vfs\.disk-space ×2/,
  );
  const file = /Full sandbox log: (.*)/.exec(audit)![1]!;
  assert.equal(await readFile(file, "utf8"), events);
  const result = formatShellRun({
    header: ["Command: echo ok", "Read-only: true", "Sandbox: enabled"],
    notes: [audit],
    run: {
      ...completed,
      stderr,
      stdout: "ok",
      stdoutBytes: 2,
      stderrBytes: 0,
      stdoutOmittedBytes: 0,
      stderrOmittedBytes: 0,
      durationMs: 5,
    },
    timeoutMs: 500,
    idleTimeoutMs: 500,
    outputFile: undefined,
  });
  assert.equal(result[tool.SHELL_OUTCOME]?.stderr, false);
  assert.doesNotMatch(text(result), /Review stderr|STDERR:|<sandbox_violations>/);
  assert.ok(text(result).endsWith(audit + "\n\nSTDOUT:\nok"));
  for (const run of [
    { ...completed, stderr: events },
    { ...completed, stderr: "error" },
    { ...completed, exitCode: 1 },
    { ...completed, reason: "timeout" as const },
    { ...completed, signal: "SIGTERM" as const },
    { ...completed, stdoutTruncated: true },
    { ...completed, stderrTruncated: true },
  ]) {
    const warning = shellDiagnostics(run, events, shell);
    assert.equal(warning.audit, undefined);
    assert.ok(warning.stderr.startsWith(run.stderr));
    assert.match(warning.stderr, /<sandbox_violations>/);
  }
  for (const other of [
    "sysctl-read hw.ncpu",
    "system-info vfs.disk-space.extra",
    "file-write-data /tmp/file",
    "network-outbound example.com",
  ]) {
    const warning = shellDiagnostics(completed, events.replace("system-info vfs.disk-space", other), shell);
    assert.equal(warning.audit, undefined);
    assert.match(warning.stderr, /<sandbox_violations>/);
  }
  assert.equal(shellDiagnostics({ ...completed, stderr: events }, "", shell).stderr, events);
  await shell.close();
  await assert.rejects(stat(file), { code: "ENOENT" });
});

await check("sandbox probes collapse while policy targets and original events remain available", async () => {
  const { shellDiagnostics } = await import("../tools/shellExecution.js");
  const events = [
    "<sandbox_violations>",
    ...Array.from({ length: 200 }, (_, i) => "Sandbox: shell(" + i + ") deny(1) sysctl-read hw.ncpu"),
    "deny file-write-create /blocked/output",
    "deny network-outbound test.invalid",
    "</sandbox_violations>",
  ].join("\n");
  const shell = new ShellSession();
  const stderr = "literal <sandbox_violations> in stderr";
  const { stderr: summary } = shellDiagnostics({ ...completed, stderr }, events, shell);
  assert.ok(summary.startsWith(stderr));
  assert.match(summary, /sysctl-read ×200/);
  assert.match(summary, /\/blocked\/output/);
  assert.match(summary, /test.invalid/);
  const file = /Full sandbox log: (.*)/.exec(summary)![1]!;
  assert.equal(await readFile(file, "utf8"), events);
  console.log(
    "sandbox bytes / lines",
    Buffer.byteLength(events),
    events.split("\n").length,
    "→",
    Buffer.byteLength(summary),
    summary.split("\n").length,
  );
  assert.ok(Buffer.byteLength(summary) < Buffer.byteLength(events) / 8);
  assert.ok(summary.split("\n").length <= 6);
  await shell.close();
  await assert.rejects(stat(file), { code: "ENOENT" });
});

console.log("Bash: working directory");

await check("cd carries over to the next call, and the result names the directory", async () => {
  const shell = new ShellSession();
  await mkdir(path.join(cwd, "sub", "inner"), { recursive: true });
  await ok({ command: "cd sub" }, shell);
  assert.equal(await pwd(shell), path.join(cwd, "sub"));
  assert.match(await ok({ command: "true" }, shell), new RegExp(`Working directory: ${path.join(cwd, "sub")}`));
  await ok({ command: "cd inner && cd .." }, shell);
  assert.equal(await pwd(shell), path.join(cwd, "sub"));
  await ok({ command: "cd .." }, shell);
  assert.equal(shell.cwd, undefined, "back at the project root nothing is remembered");
  assert.doesNotMatch(await ok({ command: "true" }, shell), /Working directory:/);
});

await check("a command that fails still moves; the exit code is kept", async () => {
  const shell = new ShellSession();
  const result = await run({ command: "cd sub && exit 3" }, shell);
  assert.equal(result.isError, true);
  assert.match(text(result), /Exit code: 3/);
  assert.equal(await pwd(shell), path.join(cwd, "sub"));
});

await check("a directory outside the allowed roots is not kept, with a note", async () => {
  const shell = new ShellSession();
  const outside = await ok({ command: "cd /" }, shell);
  assert.match(outside, /ended in \/, outside the allowed directories; the next command starts in/);
  assert.equal(await pwd(shell), cwd);
  shell.cwd = os.homedir();
  const reset = await ok({ command: "pwd -P" }, shell);
  assert.match(reset, /outside the allowed directories, so this command ran in/);
  assert.match(reset, new RegExp(`STDOUT:\\n${cwd}\\n`));
});

await check("a removed directory sends the next command to the project root, with a note", async () => {
  const shell = new ShellSession();
  await mkdir(path.join(cwd, "gone"));
  await ok({ command: "cd gone" }, shell);
  await rm(path.join(cwd, "gone"), { recursive: true });
  const result = await ok({ command: "pwd -P" }, shell);
  assert.match(result, /no longer exists, so this command ran in/);
  assert.match(result, new RegExp(`STDOUT:\\n${cwd}\\n`));
});

await check("a command stopped by its timeout does not move the directory", async () => {
  const shell = new ShellSession();
  // The command catches TERM, so its shell still exits through the trap that reports the directory.
  const stopped = await run({ command: "cd sub; trap 'exit 0' TERM; sleep 5 & wait", timeout: 300 }, shell);
  assert.match(text(stopped), /Timed out after 300 ms/);
  assert.equal(await pwd(shell), cwd);
});

await check("persistCwd: false starts every command in the project root, and the description says so", async () => {
  const off = withBash({ persistCwd: false });
  const shell = new ShellSession();
  await ok({ command: "cd sub" }, shell, off);
  assert.equal(await pwd(shell, off), cwd);
  assert.match(
    withHarness(off, () => bashTool.description),
    /Each call starts a new shell in the project root/,
  );
  assert.match(
    withHarness(builtIn, () => bashTool.description),
    /`cd` carries over to the next call/,
  );
});

await check("a sub-agent's shell keeps its own directory and shares the background commands", async () => {
  const parent = new ShellSession();
  const child = parent.child();
  await ok({ command: "cd sub" }, parent);
  assert.equal(await pwd(child), cwd);
  await ok({ command: "cd sub/inner" }, child);
  assert.equal(await pwd(parent), path.join(cwd, "sub"));
  assert.equal(child.background, parent.background);
});

await check("without a session every command starts in the project root", async () => {
  await ok({ command: "cd sub" });
  assert.equal(await pwd(), cwd);
});

console.log("Bash: background commands");

await check("a background command returns at once; BashOutput reads new output; KillBash stops it", async () => {
  const shell = new ShellSession();
  await ok({ command: "cd sub" }, shell);
  const started = Date.now();
  const result = await ok(
    { command: "pwd -P; echo ready; while true; do echo tick; sleep 0.1; done", run_in_background: true },
    shell,
  );
  assert.ok(Date.now() - started < 3_000, "the call does not wait for the command");
  const id = /Started in the background as (bash_\d+)/.exec(result)?.[1];
  assert.ok(id, result);
  assert.match(result, new RegExp(`Working directory: ${path.join(cwd, "sub")}`));
  assert.match(result, /BashOutput/);
  await waitFor(async () => /ready/.test(text(await outputOf(shell, id))), "the first output");
  // What was read is not returned again.
  await waitFor(async () => {
    const next = text(await outputOf(shell, id));
    const fresh = next.split("New output:\n")[1] ?? "";
    return /running for/.test(next) && /^tick\n/.test(fresh) && !/ready/.test(fresh);
  }, "new output only");
  assert.match(text(await bashOutputTool.call({}, { cwd, shell })), new RegExp(`${id}: running`));
  const killed = await killBashTool.call({ shell_id: id }, { cwd, shell });
  assert.match(text(killed), new RegExp(`Stopped ${id}`));
  assert.match(text(await outputOf(shell, id)), /stopped by KillBash/);
  assert.match(text(await killBashTool.call({ shell_id: id }, { cwd, shell })), /is no longer running/);
  const file = shell.background.get(id)?.outputFile;
  assert.ok(file && (await readFile(file, "utf8")).startsWith(`${path.join(cwd, "sub")}\nready\n`));
  await shell.close();
  await assert.rejects(stat(file), "closing the session removes the output file");
});

await check("a finished background command reports its exit code", async () => {
  const shell = new ShellSession();
  const result = await ok({ command: "echo done; exit 4", run_in_background: true }, shell);
  const id = /as (bash_\d+)/.exec(result)?.[1] ?? "";
  await waitFor(async () => shell.background.get(id)?.status !== "running", "the command to finish");
  const output = text(await outputOf(shell, id));
  assert.match(output, /finished with exit code 4/);
  assert.match(output, /New output:\ndone\n/);
  assert.match(text(await outputOf(shell, "bash_99")), /no background command bash_99/);
  await shell.close();
});

if (process.platform !== "win32") {
  await check("KillBash and closing the session stop the processes a command started", async () => {
    const shell = new ShellSession();
    const pidFile = path.join(cwd, "child.pid");
    const result = await ok({ command: `sleep 30 & echo $! > ${pidFile}; wait`, run_in_background: true }, shell);
    const id = /as (bash_\d+)/.exec(result)?.[1] ?? "";
    await waitFor(async () => (await readFile(pidFile, "utf8").catch(() => "")).trim() !== "", "the child pid");
    const pid = Number((await readFile(pidFile, "utf8")).trim());
    assert.ok(alive(pid));
    await killBashTool.call({ shell_id: id }, { cwd, shell });
    await waitFor(async () => !alive(pid), "the child to stop");

    await rm(pidFile);
    await ok({ command: `sleep 30 & echo $! > ${pidFile}; wait`, run_in_background: true }, shell);
    await waitFor(async () => (await readFile(pidFile, "utf8").catch(() => "")).trim() !== "", "the second pid");
    const second = Number((await readFile(pidFile, "utf8")).trim());
    assert.equal(shell.background.runningCount, 1);
    await shell.close();
    await waitFor(async () => !alive(second), "close to stop the command");
    assert.equal(shell.background.runningCount, 0);
    await rm(pidFile);
  });
}

await check("background commands are refused without a session or when the Agent turns them off", async () => {
  const none = await run({ command: "echo hi", run_in_background: true });
  assert.equal(none.isError, true);
  assert.match(text(none), /need a session/);
  const off = withBash({ background: false });
  const refused = await run({ command: "echo hi", run_in_background: true }, new ShellSession(), off);
  assert.equal(refused.isError, true);
  assert.match(text(refused), /turned off for this Agent/);
  withHarness(off, () => {
    assert.equal("run_in_background" in (bashTool.inputSchema.properties as object), false);
    assert.equal(bashOutputTool.isEnabled(), false);
    assert.equal(killBashTool.isEnabled(), false);
    assert.match(bashTool.description, /Do not start servers or watchers that never exit/);
  });
  withHarness(builtIn, () => {
    assert.equal("run_in_background" in (bashTool.inputSchema.properties as object), true);
    assert.equal(bashOutputTool.isEnabled(), true);
    assert.match(bashTool.description, /set `run_in_background`/);
  });
  assert.equal(bashOutputTool.shouldDefer, true);
  assert.equal(killBashTool.shouldDefer, true);
});

console.log("Bash: output and timeouts");

await check("a foreground timeout leaves a receipt and does not replay or finish a partial write", async () => {
  const control = new SessionControl(() => {});
  let now = 0;
  const deadline = new TurnDeadline(600_000, () => now);
  now = 584_200; // 15,800 ms remain, including the default 15,000 ms for closing the turn.
  const command = "echo $$ > writer.pid; echo once >> receipt; echo partial; sleep 4; echo late >> receipt";
  const result = await control.run("writer", () => run({ command, timeout: 300_000 }), deadline);
  assert.equal(result.isError, true);
  assert.equal(result[tool.SHELL_OUTCOME]?.stopped, true);
  assert.match(text(result), /Timed out after 800 ms/);
  assert.match(text(result), /turn deadline/);
  assert.match(text(result), /Check partial changes/);
  assert.match(text(result), /STDOUT:\npartial\n/);
  const pid = Number(await readFile(path.join(cwd, "writer.pid"), "utf8"));
  assert.ok(Number.isInteger(pid) && pid > 0);
  assert.equal(alive(pid), false, "the writer has exited before the timeout is reported");

  now += 800;
  const retry = await control.run("retry", () => run({ command }), deadline);
  assert.equal(retry.isError, true);
  assert.match(text(retry), /not started/);
  assert.equal(await readFile(path.join(cwd, "receipt"), "utf8"), "once\n");
});

await check("a zero reserve allows work until hard expiry, and an untimed turn has no cutoff", async () => {
  const control = new SessionControl(() => {});
  let now = 0;
  const deadline = new TurnDeadline(10_000, () => now);
  now = 8_500;
  const off = withBash({ finishReserveMs: 0 });
  const input = { command: "echo ran >> turns" };
  assert.match(text(await control.run("reserved", () => run(input), deadline)), /not started/);
  await control.run("allowed", () => ok(input, undefined, off), deadline);
  now = 10_000;
  const expired = await control.run("expired", () => run(input, undefined, off), deadline);
  assert.equal(expired.isError, true);
  assert.match(text(expired), /Command aborted/);
  await control.run("untimed", () => ok(input));
  assert.equal(await readFile(path.join(cwd, "turns"), "utf8"), "ran\nran\n");
});

await check("background commands keep the hard deadline during the foreground reserve", async () => {
  const shell = new ShellSession();
  try {
    const control = new SessionControl(() => {});
    let now = 0;
    const deadline = new TurnDeadline(10_000, () => now);
    now = 9_000;
    const output = await control.run(
      "background",
      () => ok({ command: "exec sleep 5", run_in_background: true }, shell),
      deadline,
    );
    const id = /as (bash_\d+)/.exec(output)?.[1] ?? "";
    assert.equal(shell.background.get(id)?.status, "running");
    now = 10_000;
    await waitFor(async () => shell.background.get(id)?.status === "killed", "hard expiry to stop the command");
  } finally {
    await shell.close();
  }
});

await check("a timeout returns the output printed until then", async () => {
  const result = await run({ command: "echo started; sleep 5", timeout: 400 });
  assert.equal(result.isError, true);
  assert.match(text(result), /Timed out after 400 ms; the command was stopped\. Output up to then is below\./);
  assert.doesNotMatch(text(result), /turn deadline/);
  assert.match(text(result), /Execution interrupted\. Check partial changes before retrying/);
  assert.match(text(result), /STDOUT:\nstarted\n/);
  const idle = await run({ command: "echo once; sleep 5", timeout: 10_000, idleTimeout: 400 });
  assert.match(text(idle), /No output for 400 ms; the command was stopped/);
  assert.match(text(idle), /Execution interrupted\. Check partial changes before retrying/);
  assert.match(text(idle), /STDOUT:\nonce\n/);
});

await check("a truncated result without a saved output file still flags missing evidence", async () => {
  const { formatShellRun } = await import("../tools/shellExecution.js");
  const result = formatShellRun({
    header: [],
    notes: [],
    run: {
      reason: "completed",
      exitCode: 0,
      signal: null,
      durationMs: 1,
      stdout: "first ... last",
      stdoutBytes: 512,
      stdoutTruncated: true,
      stdoutOmittedBytes: 502,
      stderr: "",
      stderrBytes: 0,
      stderrTruncated: false,
      stderrOmittedBytes: 0,
    },
    timeoutMs: 100,
    idleTimeoutMs: 100,
    outputFile: undefined,
  });
  assert.equal(result.isError, false);
  assert.match(text(result), /Output truncated\. Check any missing evidence/);
  assert.doesNotMatch(text(result), /The whole output is in|Review stderr/);
});

await check("long output keeps its beginning and end and names a file with the whole output", async () => {
  const small = withBash({ maxOutputBytes: 200 });
  const shell = new ShellSession();
  const result = await ok({ command: "seq 1 3000" }, shell, small);
  assert.match(result, /STDOUT:\n1\n2\n/);
  assert.match(result, /\n3000\n/);
  assert.match(result, /\[… \d+ bytes left out …\]/);
  const file = /The whole output is in (\S+);/.exec(result)?.[1];
  assert.ok(file, result);
  const whole = await readFile(file, "utf8");
  assert.equal(whole.split("\n").filter(Boolean).length, 3000);
  assert.match(path.basename(path.dirname(file)), /^easy-agent-shell-/, "the file is in the shell output directory");
  assert.equal((await stat(file)).mode & 0o777, 0o600, "the file is private");
  const short = await ok({ command: "seq 1 5" }, shell, small);
  assert.doesNotMatch(short, /whole output/);
  await shell.close();
  await assert.rejects(stat(file), "closing the session removes the file");
});

await check("a timeout above maxTimeoutMs is lowered, with a note, and the description gives both", async () => {
  const capped = withBash({ maxTimeoutMs: 1_000, timeoutMs: 5_000 });
  const result = await ok({ command: "echo hi", timeout: 5_000 }, undefined, capped);
  assert.match(result, /The timeout was lowered from 5000 ms to 1000 ms, the longest this Agent allows\./);
  const description = withHarness(capped, () => bashTool.description);
  assert.match(description, /stopped after 1000 ms unless you set `timeout` \(at most 1000 ms\)/);
  assert.match(
    JSON.stringify(withHarness(capped, () => bashTool.inputSchema.properties)),
    /default 1000, at most 1000/,
  );
});

await check("Bash-only and shell-only settings on other tools are reported", () => {
  const resolved = resolveSpec({
    tools: {
      config: {
        Bash: { persistCwd: false, background: false, maxTimeoutMs: 1_000 },
        PowerShell: { maxTimeoutMs: 1_000, persistCwd: true },
        Read: { maxTimeoutMs: 5, background: true },
      },
    },
  });
  const problems = toolConfigProblems(resolved, ["Bash", "PowerShell", "Read"]);
  assert.ok(problems.includes("tools.config.PowerShell: persistCwd apply only to Bash"), problems.join("\n"));
  assert.ok(problems.some((line) => /tools\.config\.Read: maxTimeoutMs apply only to Bash and PowerShell/.test(line)));
  assert.ok(problems.some((line) => /tools\.config\.Read: .*background apply only to Bash/.test(line)));
  assert.equal(
    problems.some((line) => line.startsWith("tools.config.Bash")),
    false,
  );
});

console.log("Bash: a session");

const fixture = createAnthropicFixture();
await fixture.start();
await writeFile(
  path.join(home, ".easy-agent", "settings.json"),
  JSON.stringify({ model: "fixture-model", models: { "fixture-model": fixtureProfile(fixture.baseURL) } }),
);
await check(
  "a session keeps the directory between turns, /clear resets it, and close stops background commands",
  async () => {
    resetSettingsCache();
    const runtime = await createAgentRuntime({
      cwd,
      trust: "session",
      services: false,
      logger: { warn() {}, error() {} },
    });
    try {
      const session = await runtime.createSession({
        persist: false,
        handlers: { permission: () => ({ decision: "allow_once" }) },
      });
      const pidFile = path.join(cwd, "session.pid");
      fixture.script([
        { kind: "tool", name: "Bash", input: { command: "cd sub" } },
        { kind: "text", text: "moved" },
        {
          kind: "tools",
          calls: [
            { name: "Bash", input: { command: "pwd -P" } },
            { name: "Bash", input: { command: `echo $$ > ${pidFile}; exec sleep 30`, run_in_background: true } },
          ],
        },
        { kind: "text", text: "started" },
      ]);
      await session.send("go to sub");
      await session.send("where are we");
      const results = ((fixture.requests.at(-1)?.body.messages as { content: unknown }[]) ?? [])
        .flatMap((message) => (Array.isArray(message.content) ? (message.content as { type: string }[]) : []))
        .filter((block) => block.type === "tool_result")
        .map((block) => JSON.stringify(block));
      assert.ok(
        results.some((value) => value.includes(`STDOUT:\\n${path.join(cwd, "sub")}`)),
        "the second turn starts where the first ended",
      );
      await waitFor(async () => (await readFile(pidFile, "utf8").catch(() => "")).trim() !== "", "the pid");
      const pid = Number((await readFile(pidFile, "utf8")).trim());
      assert.ok(alive(pid));

      // /clear starts the next command in the project root; the background command keeps running.
      await session.send("/clear");
      fixture.script([
        { kind: "tool", name: "Bash", input: { command: "pwd -P" } },
        { kind: "text", text: "here" },
      ]);
      await session.send("where are we now");
      const afterClear = JSON.stringify(fixture.requests.at(-1)?.body.messages);
      assert.ok(afterClear.includes(`STDOUT:\\n${cwd}\\n`), afterClear.slice(-600));
      assert.ok(alive(pid), "/clear leaves background commands running");
      await session.close();
      await waitFor(async () => !alive(pid), "session close to stop the command");
      assert.equal(fixture.remaining(), 0, "every scripted reply was used");
    } finally {
      await runtime.dispose();
    }
  },
);

await fixture.close();
process.chdir(os.tmpdir());
await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
console.log(`\nBash session: ${passed} passed, 0 failed.`);
