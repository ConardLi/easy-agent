/** The same catalog drives the CLI and independent per-suite production checks. */
export const EVAL_SUITES = [
  { directory: "tasks", test: "eval-tasks", minimum: 19, tag: undefined },
  { directory: "challenges", test: "eval-challenges", minimum: 5, tag: "challenge" },
  { directory: "repository-tasks", test: "eval-repository", minimum: 5, tag: "repository" },
  { directory: "general", test: "eval-general", minimum: 18, tag: "general" },
  { directory: "scenarios", test: "eval-scenarios", minimum: 57, tag: "scenarios" },
] as const;

export const GENERAL_CATEGORIES = [
  "file-management",
  "data-analysis",
  "documents",
  "research",
  "conversation",
  "long-context",
  "tool-use",
  "recovery",
  "planning",
] as const;

// Keep daily samples independent of the holdout partition. Task definitions live only in evals/.
export const SMOKE_TASKS = [
  "node-fix-pagination",
  "data-branch-reconciliation",
  "conversation-clarify",
  "tools-snapshot-audit",
  "recovery-outbox",
  "writing-gallery-delay",
] as const;

// Keep the first comparison small. Mix hard prior failures with non-coding
// controls and new transfer tasks. Never select from a run's observed scores.
export const CAPABILITY_ANCHORS = [
  "node-minimal-review-diff",
  "py-review-patch",
  "py-layered-ignore",
  "context-program-changes",
  "office-public-deck",
  "recovery-outbox",
] as const;

export function selectTrack<T extends { id: string; tags: string[]; category?: string }>(
  tasks: readonly T[],
  track = "all",
  inventory = false,
): T[] {
  const smoke = new Set<string>(SMOKE_TASKS);
  const anchors = new Set<string>(CAPABILITY_ANCHORS);
  if (!["all", "smoke", "regular", "objective", "capability", "regression", "holdout", "live"].includes(track))
    throw new Error("unknown evaluation track: " + track);
  return tasks.filter((task) => {
    const live = task.tags.includes("live-source");
    if (track === "live") return live;
    if (live) return inventory && track === "all";
    if (track === "all") return true;
    const reserved = task.tags.includes("holdout");
    if (track === "holdout") return reserved;
    if (track === "capability" || track === "regression" || track === "objective") {
      if (reserved || task.tags.includes("judge")) return false;
      return (
        track === "objective" ||
        (track === "regression" && task.category === "coding") ||
        anchors.has(task.id) ||
        task.tags.includes("transfer")
      );
    }
    return !reserved && (track !== "smoke" || smoke.has(task.id));
  });
}
