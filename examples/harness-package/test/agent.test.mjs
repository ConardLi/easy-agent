// Offline checks: no model is called. Run with `npm test` once `eagent` is installed.
import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createAgentRuntime, loadHarnessPackage } from "eagent/sdk";
import { parsePolicy, whyNotPaid } from "../agent.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const policy = parsePolicy(await readFile(path.join(root, "policy.md"), "utf8"));

test("the policy file gives each category a limit and a receipt amount", () => {
  assert.deepEqual([...policy.keys()], ["meal", "hotel", "taxi", "train", "flight"]);
  assert.deepEqual(policy.get("taxi"), { limit: 80, receiptAbove: 30 });
  assert.deepEqual(policy.get("hotel"), { limit: 180, receiptAbove: 0 });
});

test("whyNotPaid pays what the policy pays and says why not", () => {
  assert.equal(whyNotPaid(policy, { category: "taxi", amount: 42, receipt: true }), undefined);
  assert.equal(whyNotPaid(policy, { category: "meal", amount: 20, receipt: false }), undefined);
  assert.equal(whyNotPaid(policy, { category: "meal", amount: 75, receipt: true }), "meal is limited to 60 EUR");
  assert.equal(
    whyNotPaid(policy, { category: "taxi", amount: 42, receipt: false }),
    "taxi above 30 EUR needs a receipt",
  );
  assert.equal(
    whyNotPaid(policy, { category: "hotel", amount: 90, receipt: false }),
    "hotel above 0 EUR needs a receipt",
  );
  assert.equal(
    whyNotPaid(policy, { category: "minibar", amount: 5, receipt: true }),
    'the policy has no category "minibar"',
  );
  assert.equal(whyNotPaid(policy, { category: "train", amount: 0, receipt: true }), "the amount must be more than 0");
});

test("a runtime offers the package's tools, policy, filed claims, and permission step", async () => {
  const workspace = await realpath(await mkdtemp(path.join(os.tmpdir(), "expense-desk-")));
  try {
    const harness = await loadHarnessPackage(root, { cwd: workspace });
    assert.equal(harness.name, "expense-desk");
    // The policy text came from the file the package ships.
    const section = harness.promptSections.find((item) => item.name === "expense_policy");
    assert.match(section?.text ?? "", /\| taxi \| 80 \| 30 \|/);

    const runtime = await createAgentRuntime({ cwd: workspace, harness, services: false });
    try {
      const inventory = await runtime.getInventory();
      // The inventory lists every tool; the ones the Agent leaves out are not enabled.
      const offered = inventory.tools.filter((tool) => tool.enabled).map((tool) => tool.name);
      assert.deepEqual(offered.sort(), ["CheckExpense", "FileClaim"]);
      assert.ok(inventory.promptSections.some((item) => item.name === "expense_policy" && item.enabled));
      const claims = inventory.contextSources.find((item) => item.name === "filed_claims");
      assert.equal(claims?.enabled, true);
      assert.equal(claims?.evaluation, "turn");
      const step = inventory.permissionSteps.find((item) => item.name === "claim-policy");
      assert.equal(step?.source, "sdk");
      assert.deepEqual(step?.position, { before: "read-only" });
      assert.ok(inventory.codeComponents.every((item) => item.harness === "expense-desk"));
    } finally {
      await runtime.dispose();
    }
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
