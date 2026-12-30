/** Validate every shipped task. Each suite has its own production-test process and timeout. */
import assert from "node:assert/strict";
import * as path from "node:path";
import { test } from "node:test";
import { REPOSITORY_ROOT } from "./eval/runner.js";
import { EVAL_SUITES, GENERAL_CATEGORIES, selectTrack, SMOKE_TASKS } from "./eval/suites.js";
import { loadSuiteTasks, validateTask } from "./eval/tasks.js";

const selected = process.argv[2];
const groups = EVAL_SUITES.filter(({ directory }) => !selected || selected === directory);
assert.ok(groups.length, "unknown evaluation suite");
for (const { directory, minimum, tag } of groups) {
  test(`${directory}: shipped tasks fail untouched and pass with their reference solutions`, {
    skip: process.platform === "win32",
  }, async () => {
    const root = path.join(REPOSITORY_ROOT, "evals");
    const tasks = await loadSuiteTasks(root, directory);
    if (directory === "scenarios") {
      const all = await loadSuiteTasks(root, "all");
      const smoke = selectTrack(all, "smoke");
      const reserved = selectTrack(all, "holdout");
      assert.deepEqual(new Set(smoke.map((t) => t.id)), new Set(SMOKE_TASKS));
      assert.ok(reserved.length >= 8);
      const live = selectTrack(all, "live");
      assert.ok(live.length >= 2);
      const regular = selectTrack(all, "regular");
      assert.equal(regular.length + reserved.length + live.length, all.length);
      const objective = selectTrack(all, "objective");
      assert.deepEqual(
        objective,
        regular.filter((task) => !task.tags.includes("judge")),
      );
      assert.ok(objective.length < regular.length);
      assert.ok(objective.every((task) => !reserved.includes(task) && !live.includes(task)));
      assert.equal(selectTrack(all, "all", true).length, all.length);
      assert.ok(live.every((t) => !selectTrack(all, "all").includes(t)));
      assert.ok(smoke.every((t) => !reserved.includes(t)));
      assert.throws(() => selectTrack(all, "unknown"), /unknown evaluation track/);
    }
    if (directory === "general") {
      await loadSuiteTasks(root, "all"); // IDs must also be unique across suites.
      for (const category of GENERAL_CATEGORIES) {
        assert.ok(tasks.filter((t) => t.category === category).length >= 2, `missing coverage for ${category}`);
      }
    }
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
