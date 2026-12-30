/** The same catalog drives the CLI and independent per-suite production checks. */
export const EVAL_SUITES = [
  { directory: "tasks", test: "eval-tasks", minimum: 24, tag: undefined },
  { directory: "challenges", test: "eval-challenges", minimum: 5, tag: "challenge" },
  { directory: "repository-tasks", test: "eval-repository", minimum: 4, tag: "repository" },
  { directory: "general", test: "eval-general", minimum: 18, tag: "general" },
  { directory: "scenarios", test: "eval-scenarios", minimum: 47, tag: "scenarios" },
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
  "tools-print-quotes",
  "recovery-outbox",
  "writing-gallery-delay",
] as const;

export function selectTrack<T extends { id: string; tags: string[] }>(
  tasks: readonly T[],
  track = "all",
  inventory = false,
): T[] {
  const smoke = new Set<string>(SMOKE_TASKS);
  if (!["all", "smoke", "regular", "objective", "holdout", "live"].includes(track))
    throw new Error("unknown evaluation track: " + track);
  return tasks.filter((task) => {
    const live = task.tags.includes("live-source");
    if (track === "live") return live;
    if (live) return inventory && track === "all";
    if (track === "all") return true;
    const reserved = task.tags.includes("holdout");
    if (track === "holdout") return reserved;
    if (track === "objective") return !reserved && !task.tags.includes("judge");
    return !reserved && (track !== "smoke" || smoke.has(task.id));
  });
}
