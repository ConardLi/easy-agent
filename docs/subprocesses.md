# Subprocess execution

Bash, PowerShell, command hooks and custom status-line commands use the same subprocess runner. It captures stdout and stderr in separate fixed-size buffers and keeps reading after one fills, so a chatty command does not stall on a full pipe. Hooks and the status line keep the last bytes of each stream with a count of omitted bytes. Bash and PowerShell keep about half the limit from the beginning and half from the end, joined at whole lines with a note of the bytes left out between them.

| Caller | Captured output per stream | Wall limit | Idle limit |
| --- | ---: | ---: | ---: |
| Bash | 30,000 bytes | 120 seconds by default; `timeout` overrides it, up to 600 seconds | Same as wall limit by default; `idleTimeout` overrides it |
| PowerShell | 30,000 bytes | 120 seconds by default; `timeout` overrides it, up to 600 seconds | Same as wall limit by default; `idleTimeout` overrides it |
| Command hook | 64 KiB | Hook `timeout`, default 60 seconds | Same as hook timeout |
| Custom status line | 8 KiB | 2 seconds | 2 seconds |

The wall timer measures total runtime. The idle timer resets whenever stdout or stderr produces data. A command can therefore hit either limit independently. Bash's live progress view retains at most 8,000 characters and continues to show the latest output and a heartbeat while the command runs.

On Unix, each command starts in its own process group. Timeout, idle timeout and cancellation send `SIGTERM` to the group, wait 500 milliseconds, then send `SIGKILL` if it has not closed. On Windows, Node.js has no Job Object API; the runner uses `taskkill /T /F` to terminate the process tree. The result is returned only after the child and its stdio streams close. Spawn failures and signal exits remain distinguishable from non-zero exit codes.

Hooks that exceed the output limit do not inject truncated text into the model context or parse incomplete JSON. An oversized `PreToolUse` result blocks the tool; other oversized hook results are reported as non-blocking errors. A status-line command with oversized output falls back to the built-in footer. Normal-size stdout, stderr and exit-code behavior is unchanged.

The limits come from the Agent's `tools.config.<tool>` (`timeoutMs`, `maxTimeoutMs`, `maxOutputBytes`); a longer `timeout` than `maxTimeoutMs` is lowered to it with a note in the result.

A foreground shell result reports the process exit code or stop reason. A zero exit means the shell completed successfully. The result marks the task goal as unverified because a pipeline, final print or cleanup can mask an earlier failure. Check a response, read back the changed file or run a relevant test. A word such as “error” in normal output does not change the exit status.

Bash groups repeated sandbox events separately from the command's stderr. File and network blocks appear first. The summary lists up to five groups and links to the full event log in the private shell output directory. The session removes the log on close.

When Bash or PowerShell output is cut, the combined output is also written whole to a private file (mode 0600) in a per-process directory under the system temp directory. The result names the file; the model searches it with the shell. The files of a session are removed when it closes, and the directory when the process exits. A command stopped by its timeout or idle timeout returns the output it printed until then, with the reason.

Bash keeps two kinds of state for a session:

- The working directory. Each command still runs in a new shell. A trap at the start of the script writes the directory the shell exits in to a private file, and the next command starts there. Only a command that exited on its own moves it; one stopped by a timeout or cancellation leaves it as it was. A directory outside the tools' allowed roots, or one that no longer exists, sends the next command back to the project root with a note. `/clear`, clearing the context after a plan, and switching sessions start again at the project root. A sub-agent keeps its own directory. File tools still resolve relative paths from the project root. `tools.config.Bash.persistCwd: false` turns this off.
- Background commands. A call with `run_in_background` starts the command with its stdout and stderr going to a private output file and returns an id at once. BashOutput returns the output written since the last read (at most `maxOutputBytes`, its end) and the status; KillBash stops the command's process group (`SIGTERM`, then `SIGKILL` after 2 seconds). Sub-agents share the session's background commands. Closing the session stops them and removes their files; when the process exits, any still running get `SIGKILL`. Commands that would run in the sandbox are refused in the background, because a sandboxed command holds the sandbox runtime until it ends. `tools.config.Bash.background: false` turns background commands off and removes BashOutput and KillBash.

PowerShell keeps neither: every command starts in the project root, and none runs in the background.

Run `npm run test:controlled-process` to check large output, beginning-and-end capture, normal and signal exits, wall and idle timeouts, cancellation, descendant cleanup, Bash progress and hook output limits, and `npm run test:bash-session` (macOS and Linux) for the working directory, background commands, timeout output and the whole-output file. Both run in `npm run verify:production`.
