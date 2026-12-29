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

test("text cadence excludes startup, uses strict thresholds and separates service, visible feedback and delivery", () => {
  const row = summarize(
    [
      { phase: "progress", at: 120 },
      { phase: "reply", at: 200 },
      { phase: "update", at: 250 },
      { phase: "update", at: 1250 },
      { phase: "update", at: 4250 },
      { phase: "update", at: 9250 },
      { phase: "update", at: 14251 },
      { phase: "delivery", at: 14251 },
      { phase: "end", at: 14300 },
    ],
    [16, 17, 50, 90],
  );
  expect(row).toMatchObject({
    firstFeedbackMs: 120,
    replyMs: 200,
    firstVisibleMs: 250,
    deliveryMs: 14251,
    updates: 5,
    gapP50Ms: 3000,
    gapP95Ms: 5001,
    maxGapMs: 5001,
    pauses1s: 3,
    pauses3s: 2,
    pauses5s: 1,
    longestSilenceMs: 5001,
    frameIntervals: 4,
    frameP95Ms: 90,
    maxFrameMs: 90,
    framesOver50Ms: 1,
  });
});

test("missing observations and cancellation leave the unobserved phases unknown", () => {
  expect(summarize([])).toMatchObject({ deliveryMs: null, longestSilenceMs: null, firstVisibleMs: null, frameP95Ms: null, framesOver50Ms: null });
  expect(summarize([{ phase: "end", reason: "aborted", at: 300 }])).toMatchObject({ turn: "aborted", longestSilenceMs: 300, updates: 0, firstVisibleMs: null });
  expect(
    summarize([
      { phase: "update", at: 301 },
      { phase: "end", at: 400 },
    ]),
  ).toMatchObject({ gapP50Ms: null, maxGapMs: null, longestSilenceMs: 301 });
  expect(
    summarize([
      { phase: "end", at: 100 },
      { phase: "update", at: 120 },
      { phase: "delivery", at: 120 },
    ]),
  ).toMatchObject({ deliveryMs: 120, longestSilenceMs: 120 });
});

test("request resolution alone does not imply that a user intervened", () => {
  const row = summarize([
    { phase: "proposal", id: "a", at: 1, name: "Read" },
    { phase: "run", id: "a", at: 2 },
    { phase: "result", id: "a", at: 3 },
    { phase: "proposal", id: "b", at: 4, name: "Write" },
    { phase: "open", id: "1", kind: "permission", toolId: "b", at: 5 },
    { phase: "visible", id: "1", at: 10 },
    { phase: "decision", id: "1", kind: "permission", reason: "response", at: 15 },
    { phase: "run", id: "b", at: 17 },
    { phase: "result", id: "b", at: 21 },
    { phase: "open", id: "2", kind: "question", at: 22 },
    { phase: "visible", id: "2", at: 23 },
    { phase: "decision", id: "2", kind: "question", reason: "interrupt", at: 26 },
    { phase: "end", at: 27 },
  ]);
  expect(row).toMatchObject({ automaticCalls: 1, prompts: 2, decisions: 2, approvalClicks: 1, questionReplies: 0, waitMs: 8 });
});
