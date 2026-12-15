/**
 * PowerShell's `-Command` ends with exit code 1 whenever the script's last statement failed,
 * so a native program's own exit code is lost: a hook that runs `node check.js` and exits 2
 * to block would read as a plain failure. This wrapper runs the script unchanged and, only
 * when it ends in failure after a native program has run, exits with that program's code.
 * A script that succeeds, or that calls `exit` itself, keeps its own status.
 */
export function powerShellCommandScript(command: string): string {
  // A newline (not `;`) keeps a trailing `# comment` in the script from swallowing the check.
  // `Test-Path variable:` keeps the check valid under `Set-StrictMode`.
  return `${command}\nif (-not $?) { if ((Test-Path -LiteralPath variable:\\LASTEXITCODE) -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; exit 1 }`;
}
