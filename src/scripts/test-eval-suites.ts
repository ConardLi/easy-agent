/** Validate every shipped task. Each suite has its own production-test process and timeout. */
import assert from "node:assert/strict";
import * as path from "node:path";
import { test } from "node:test";
import { REPOSITORY_ROOT } from "./eval/runner.js";
import { loadTasks, validateTask } from "./eval/tasks.js";

const suites = [
  { directory: "tasks", minimum: 24, tag: undefined },
  { directory: "challenges", minimum: 6, tag: "challenge" },
  { directory: "repository-tasks", minimum: 4, tag: "repository" },
];
const selected = process.argv[2];
const groups = suites.filter(({ directory }) => !selected || selected === directory);
assert.ok(groups.length, "unknown evaluation suite");
for (const { directory, minimum, tag } of groups) {
  test(`${directory}: shipped tasks fail untouched and pass with their reference solutions`, {
    skip: process.platform === "win32",
  }, async () => {
    const tasks = await loadTasks(path.join(REPOSITORY_ROOT, "evals", directory));
    assert.ok(tasks.length >= minimum, `the full ${directory} suite must be present`);
    if (tag)
      assert.ok(
        tasks.every((task) => task.tags.includes(tag)),
        `every task must carry the ${tag} tag`,
      );
    for (let i = 0; i < tasks.length; i += 2) {
      const batch = await Promise.all(tasks.slice(i, i + 2).map((task) => validateTask(task)));
      for (const result of batch) assert.ok(result.ok, `${result.id}: ${result.problems.join("\n")}`);
    }
  });
}
