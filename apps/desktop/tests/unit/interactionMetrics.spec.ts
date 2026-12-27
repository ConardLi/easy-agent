import { expect, test } from "@playwright/test";
import { summarize } from "../helpers/interactionMetrics";

test("duplicate events and overlapping tool and confirmation windows count once", () => {
  const row = summarize([
    { phase: "proposal", id: "a", name: "Bash", at: 2 },
    { phase: "proposal", id: "a", name: "Bash", at: 3 },
    { phase: "proposal", id: "b", name: "Write", at: 4 },
    { phase: "open", id: "1", at: 5 },
    { phase: "open", id: "1", at: 5 },
    { phase: "open", id: "2", at: 6 },
    { phase: "visible", id: "1", at: 10 },
    { phase: "visible", id: "2", at: 15 },
    { phase: "decision", id: "2", at: 20 },
    { phase: "decision", id: "1", at: 30 },
    { phase: "run", id: "a", at: 31 },
    { phase: "run", id: "b", at: 32 },
    { phase: "run", id: "a", at: 34 },
    { phase: "result", id: "a", at: 40 },
    { phase: "result", id: "b", at: 50 },
    { phase: "reply", at: 55 },
    { phase: "end", at: 56 },
  ]);
  expect(row).toMatchObject({ calls: 2, bash: 1, prompts: 2, decisions: 2, waitMs: 20, dispatchMs: 31, toolMs: 19, replyMs: 55, endMs: 56 });
});
test("a denied proposal is never timed as executed and unobserved waits are unknown", () => {
  expect(
    summarize([
      { phase: "proposal", id: "x", at: 1 },
      { phase: "open", id: "1", at: 3 },
      { phase: "result", id: "x", at: 5, error: true },
    ]),
  ).toMatchObject({ errors: 1, turn: "unknown", waitMs: null, dispatchMs: null, toolMs: null, replyMs: null });
});
