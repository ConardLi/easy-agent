/** Fallback violation detection for platforms or commands without a runtime event. */

const SANDBOX_VIOLATION_INDICATORS = [
  "Operation not permitted",
  "operation not permitted",
  "Permission denied",
  "permission denied",
  "Read-only file system",
  "read-only file system",
  "sandbox-exec:",
  "deny file-write",
  "deny network-outbound",
  "EPERM",
  "EACCES",
  "EROFS",
];

const VIOLATION_TAG_RE = /<sandbox_violations>[\s\S]*?<\/sandbox_violations>/g;

export function looksLikeSandboxViolation(stderr: string): boolean {
  if (!stderr) return false;
  return SANDBOX_VIOLATION_INDICATORS.some((indicator) => stderr.includes(indicator));
}

/**
 * Wraps stderr in a sandbox_violations tag IF we believe a sandbox
 * denial caused the failure. Returns the stderr unchanged otherwise.
 */
export function annotateStderrWithSandboxFailures(stderr: string, exitCode: number | null): string {
  if (!stderr) return stderr;
  if (exitCode === 0 || exitCode === null) return stderr;
  if (!looksLikeSandboxViolation(stderr)) return stderr;
  if (VIOLATION_TAG_RE.test(stderr)) {
    VIOLATION_TAG_RE.lastIndex = 0;
    return stderr;
  }
  return `${stderr}\n<sandbox_violations>\nThe command appears to have been blocked by the sandbox. The error indicators above (e.g. "Operation not permitted") are typical of file-write or network policy violations.\n</sandbox_violations>`;
}

/** UI-side: strip the tag before showing stderr to the human. */
export function removeSandboxViolationTags(text: string): string {
  return text.replace(VIOLATION_TAG_RE, "").trim();
}

/** Returns true if the stderr carries a sandbox-violations tag. */
export function hasSandboxViolationTag(text: string): boolean {
  if (!text) return false;
  const re = /<sandbox_violations>/;
  return re.test(text);
}

/**
 * Seatbelt can report these startup probes for every process even when the
 * command succeeds without writing to stderr. Match the runtime envelope
 * before grouping or abbreviating any event. Never call this on child output.
 */
export function sandboxProbeNote(events: string): string | undefined {
  const lines = events.trim().split(/\r?\n/);
  if (lines.length < 3 || lines[0] !== "<sandbox_violations>" || lines.at(-1) !== "</sandbox_violations>") return;
  const counts = new Map<string, number>();
  for (const line of lines.slice(1, -1)) {
    const probe = /^[\w.+-]+\(\d+\) deny\(1\) (sysctl-read kern\.iossupportversion|system-info vfs\.disk-space)$/.exec(
      line,
    )?.[1];
    if (!probe) return;
    counts.set(probe, (counts.get(probe) ?? 0) + 1);
  }
  return "Sandbox denied system probes: " + [...counts].map(([name, count]) => name + " ×" + count).join(", ");
}

/** Only reduce events appended by the sandbox. A process can print tag-like text of its own. */
export function summarizeSandboxEvents(events: string): string {
  const lines = events
    .replace(/^\s*<sandbox_violations>\s*|\s*<\/sandbox_violations>\s*$/g, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const groups = new Map<string, { count: number; priority: number }>();
  for (const line of lines) {
    // The macOS monitor reports the same probes for each child, each with its own pid.
    const denial = line.match(/\bdeny(?:\(\d+\))?\s+(.+)$/i)?.[1] ?? line;
    const operation = denial.split(/\s/, 1)[0]!;
    const system = /^(?:sysctl-read|mach-lookup|process-info-\S+)$/i.test(operation);
    const key = system ? operation : denial;
    const priority = system ? 2 : /file-|network-|blocked|policy|denied/i.test(key) ? 0 : 1;
    const group = groups.get(key);
    if (group) group.count++;
    else groups.set(key, { count: 1, priority });
  }
  const ranked = [...groups].sort((a, b) => a[1].priority - b[1].priority);
  const details = ranked.slice(0, 5).map(([key, { count }]) => {
    const label = key.length > 200 ? key.slice(0, 120) + "…" + key.slice(-76) : key;
    return label + (count > 1 ? " ×" + count : "");
  });
  if (ranked.length > details.length) details.push("+" + (ranked.length - details.length) + " groups");
  const sharedTempWrite = ranked.some(([key]) => /^file-write-\S+\s+\/(?:private\/)?tmp\//.test(key));
  return (
    "Sandbox events (" +
    lines.length +
    "): " +
    details.join(" · ") +
    (sharedTempWrite
      ? "\nOnly if the user allows temporary files, use mktemp -d under $TMPDIR for a private directory. A failed write can leave an old file in place. Do not run it. Chain creation and use with &&."
      : ranked[0]?.[1].priority === 0
        ? "\nCheck the target path or host against sandbox policy before retrying."
        : "")
  );
}
