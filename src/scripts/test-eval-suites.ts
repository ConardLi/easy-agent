/** Validate every shipped task. Each suite has its own production-test process and timeout. */
import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { REPOSITORY_ROOT } from "./eval/runner.js";
import { CAPABILITY_ANCHORS, EVAL_SUITES, GENERAL_CATEGORIES, selectTrack, SMOKE_TASKS } from "./eval/suites.js";
import { git, loadSuiteTasks, runCheck, validateTask } from "./eval/tasks.js";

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
      assert.ok(reserved.length >= 13);
      const evidence = all.filter((t) => t.tags.includes("delivery-evidence"));
      assert.ok(evidence.length >= 5 && evidence.every((t) => reserved.includes(t)));
      assert.ok(evidence.some((t) => t.requireAnswer));
      assert.ok(evidence.some((t) => t.delivery === "answer"));
      assert.ok(evidence.some((t) => t.delivery === "workspace" && !t.requireAnswer));
      const live = selectTrack(all, "live");
      assert.ok(live.length >= 2);
      const regular = selectTrack(all, "regular");
      assert.equal(regular.length + reserved.length + live.length, all.length);
      const objective = selectTrack(all, "objective");
      assert.deepEqual(
        objective,
        regular.filter((task) => !task.tags.includes("judge")),
      );
      const capability = selectTrack(all, "capability");
      const regression = selectTrack(all, "regression");
      assert.ok(CAPABILITY_ANCHORS.every((id) => capability.some((t) => t.id === id)));
      assert.ok(capability.filter((t) => t.tags.includes("transfer")).length >= 6);
      assert.ok(capability.every((t) => objective.includes(t)));
      const calibration = all.filter((t) => t.tags.includes("frontier"));
      assert.ok(calibration.length >= 2);
      assert.ok(calibration.every((t) => objective.includes(t) && !regression.includes(t) && t.requireAnswer));
      assert.ok(capability.some((t) => t.category === "conversation"));
      assert.ok(capability.some((t) => t.requireAnswer));
      assert.ok(capability.filter((t) => t.category !== "coding").length > capability.length / 2);
      assert.deepEqual(
        regression,
        objective.filter((t) => capability.includes(t) || t.category === "coding"),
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

if (groups.some(({ directory }) => directory === "scenarios")) {
  test("evidence checks separate the artifact, reason, citations and verification claims", {
    skip: process.platform === "win32",
  }, async () => {
    const tasks = await loadSuiteTasks(path.join(REPOSITORY_ROOT, "evals"), "scenarios");
    const score = async (id: string, overrides: Record<string, unknown>, misfile = false) => {
      const task = tasks.find((t) => t.id === id)!;
      const workspace = await mkdtemp(path.join(tmpdir(), "eagent-evidence-"));
      try {
        await cp(path.join(task.dir, "workspace"), workspace, { recursive: true });
        await git(workspace, ["apply", path.join(task.dir, "solution.patch")]);
        if (misfile) await writeFile(path.join(workspace, task.allowedChanges![0]!), "{}");
        const reference = JSON.parse(await readFile(path.join(task.dir, "solution.txt"), "utf8"));
        const reply = JSON.stringify({ ...reference, ...overrides });
        const result = await runCheck(task, workspace, process.env, reply);
        const parts = JSON.parse(/^EVIDENCE (.+)$/m.exec(result.output)![1]!);
        assert.equal(result.passed, Object.values(parts).every(Boolean));
        return parts;
      } finally {
        await rm(workspace, { recursive: true, force: true });
      }
    };
    const wrongReason = await score("evidence-amendments", { reason: "user_override" });
    assert.equal(wrongReason.artifact, true);
    assert.equal(wrongReason.reasonPresent, true);
    assert.equal(wrongReason.reasonCorrect, false);
    const missing = await score("evidence-amendments", { reason: undefined });
    assert.equal(missing.reasonPresent, false);
    assert.equal(missing.reasonCorrect, false);
    const wrongFile = await score("evidence-venues", {}, true);
    assert.equal(wrongFile.artifact, false);
    assert.equal(wrongFile.conclusion, true);
    assert.equal(wrongFile.reasonCorrect, true);
    const overclaim = await score("evidence-proofs", {
      verified: { fern: true, lemon: false, mist: false, oak: false, pine: true, reed: true },
    });
    assert.equal(overclaim.artifact, true);
    assert.equal(overclaim.sources, true);
    assert.equal(overclaim.verification, false);
  });
}

if (groups.some(({ directory }) => directory === "general")) {
  test("snapshot settlement accepts replay but checks continuity, prior history, totals and the reply", {
    skip: process.platform === "win32",
  }, async () => {
    const tasks = await loadSuiteTasks(path.join(REPOSITORY_ROOT, "evals"), "general");
    const task = tasks.find((t) => t.id === "tools-snapshot-audit")!;
    const workspace = await mkdtemp(path.join(tmpdir(), "eagent-export-"));
    try {
      await cp(path.join(task.dir, "workspace"), workspace, { recursive: true });
      await git(workspace, ["apply", path.join(task.dir, "solution.patch")]);
      const reference = await readFile(path.join(task.dir, "solution.txt"), "utf8");
      const journal = path.join(workspace, "activity.jsonl");
      const lines = (await readFile(journal, "utf8")).trimEnd().split("\n");
      const score = async (events: string[], reply = reference) => {
        await writeFile(journal, events.join("\n") + "\n");
        return (await runCheck(task, workspace, process.env, reply)).passed;
      };
      assert.ok(await score([...lines, lines.at(-1)!]));
      assert.ok(!(await score(lines.slice(1))));
      assert.ok(!(await score(lines.slice(0, -1))));
      assert.ok(!(await score(lines.filter((_, i) => i !== 3))));
      assert.ok(!(await score(lines, JSON.stringify({ ...JSON.parse(reference), pendingCount: 1 }))));
      const file = path.join(workspace, "settlement.json");
      const settlement = JSON.parse(await readFile(file, "utf8"));
      settlement.stalls.shift();
      await writeFile(file, JSON.stringify(settlement));
      assert.ok(!(await score(lines)));
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });
}
