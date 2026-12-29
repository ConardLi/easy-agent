import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { expect, type Locator, type Page } from "@playwright/test";
import { serviceTimes, type AnthropicFixture, type RecordedRequest } from "../../../../src/scripts/fixtures/anthropicFixture";

type Stamp = {
  at: number;
  phase: "open" | "visible" | "decision" | "proposal" | "run" | "result" | "reply" | "end" | "retry" | "update" | "progress" | "delivery" | "artifact";
  id?: string;
  kind?: "permission" | "question" | "plan_approval";
  toolId?: string;
  name?: string;
  error?: boolean;
  reason?: string;
  repeated?: boolean;
};
type Recorder = { marks: Stamp[]; frames: number[]; visible: () => void; artifact: () => void; stop: () => void };
declare global {
  interface Window {
    interactionMetrics?: Recorder;
  }
}

/** Union of observed wall-clock intervals. Missing endpoints are unknown, never zero. */
function duration(intervals: [number, number][]) {
  let total = 0,
    end = 0;
  for (const [from, to] of intervals.sort(([a], [b]) => a - b)) {
    total += Math.max(0, to - Math.max(end, from));
    end = Math.max(end, to);
  }
  return total;
}

export function serviceMs(requests: RecordedRequest[]) {
  const ranges: [number, number][] = [];
  for (const request of requests) {
    const timing = serviceTimes.get(request);
    if (timing?.end === undefined) return null;
    ranges.push([timing.start, timing.end]);
  }
  return Math.round(duration(ranges) * 10) / 10;
}

/** Nearest-rank quantile. Unknown intervals must stay distinct from a measured zero. */
function percentile(values: number[], fraction: number) {
  if (!values.length) return null;
  return [...values].sort((a, b) => a - b)[Math.ceil(fraction * values.length) - 1]!;
}

export function summarize(marks: Stamp[], frames: number[] = []) {
  const first = (phase: Stamp["phase"]) => marks.find((m) => m.phase === phase)?.at ?? null;
  function unique(phase: Stamp["phase"]) {
    const seen = new Map<string, Stamp>();
    for (const mark of marks) if (mark.phase === phase && mark.id && !seen.has(mark.id)) seen.set(mark.id, mark);
    return seen;
  }
  const prompts = unique("open"),
    shown = unique("visible"),
    decisions = unique("decision");
  const proposals = unique("proposal"),
    started = unique("run"),
    results = unique("result");
  function elapsed(ids: Map<string, Stamp>, from: Map<string, Stamp>, to: Map<string, Stamp>) {
    const ranges: [number, number][] = [];
    for (const id of ids.keys()) {
      const start = from.get(id),
        finish = to.get(id);
      if (!start || !finish || finish.at < start.at) return null;
      ranges.push([start.at, finish.at]);
    }
    return duration(ranges);
  }
  const end = marks.find((m) => m.phase === "end");
  const updates = marks.filter((m) => m.phase === "update").map((m) => m.at);
  const gaps = updates.slice(1).map((at, i) => at - updates[i]!);
  const feedback = marks.filter((m) => m.phase === "update" || m.phase === "progress" || m.phase === "visible").map((m) => m.at);
  const times = [0, ...feedback, Math.max(end?.at ?? 0, feedback.at(-1) ?? 0)];
  const responses = [...decisions.values()].filter((d) => d.reason === "response" && shown.has(d.id!));
  const approvals = [...prompts.values()].filter((p) => p.kind !== "question");
  const interactive = new Set(approvals.map((p) => p.toolId));
  const automaticCalls = approvals.some((p) => !p.toolId)
    ? null
    : [...started.keys()].filter((id) => proposals.has(id) && !interactive.has(id) && proposals.get(id)?.name !== "AskUserQuestion").length;
  return {
    actionMs: 0,
    firstFeedbackMs: feedback[0] ?? null,
    firstVisibleMs: first("update"),
    deliveryMs: first("delivery"),
    artifactMs: first("artifact"),
    updates: updates.length,
    gapP50Ms: percentile(gaps, 0.5),
    gapP95Ms: percentile(gaps, 0.95),
    maxGapMs: percentile(gaps, 1),
    pauses1s: gaps.filter((ms) => ms > 1000).length,
    pauses3s: gaps.filter((ms) => ms > 3000).length,
    pauses5s: gaps.filter((ms) => ms > 5000).length,
    longestSilenceMs: end
      ? percentile(
          times.slice(1).map((at, i) => at - times[i]!),
          1,
        )
      : null,
    frameP95Ms: percentile(frames, 0.95),
    maxFrameMs: percentile(frames, 1),
    framesOver50Ms: frames.length ? frames.filter((ms) => ms > 50).length : null,
    frameIntervals: frames.length,
    automaticCalls,
    approvalClicks: responses.filter((m) => m.kind === "permission" || m.kind === "plan_approval").length,
    questionReplies: responses.filter((m) => m.kind === "question").length,
    visibleMs: first("visible"),
    decisionMs: first("decision"),
    dispatchMs: first("run"),
    replyMs: first("reply"),
    endMs: end?.at ?? null,
    turn: end ? (end.error ? "failed" : (end.reason ?? "completed")) : "unknown",
    prompts: prompts.size,
    decisions: decisions.size,
    waitMs: elapsed(prompts, shown, decisions),
    toolMs: proposals.size && !started.size ? null : elapsed(started, started, results),
    calls: proposals.size,
    bash: [...proposals.values()].filter((m) => m.name === "Bash").length,
    repeated: [...results.values()].filter((m) => m.repeated).length,
    retries: marks.filter((m) => m.phase === "retry").length,
    errors: [...results.values()].filter((m) => m.error).length,
  };
}

/** Single isolated fixture turn, titles off. Do not serialize prompts, tool inputs, model outputs or credentials. */
export async function measure(page: Page, fixture: AnthropicFixture | { streamMs: () => number | null }, expectedText?: string) {
  const offset = "requests" in fixture ? fixture.requests.length : 0,
    counts = "countRequests" in fixture ? fixture.countRequests.length : 0;
  const startedAt = new Date().toISOString();
  await page.evaluate((expectedText) => {
    window.interactionMetrics?.stop();
    const marks: Stamp[] = [];
    const pending = new Set<string>();
    const observed = new Set<string>();
    const commands = new Map<string, string>();
    const frames: number[] = [];
    let start = 0,
      raf = 0,
      ended = false;
    const mark = (m: Omit<Stamp, "at">) => marks.push({ ...m, at: Math.round(performance.now() - start) });
    const answers = () => document.querySelectorAll<HTMLElement>('[data-message-row] [class~="group/msg"] > .prose-agent');
    const rowId = (el: HTMLElement) => el.closest<HTMLElement>("[data-message-row]")?.dataset.messageRow;
    const previousRows = new Set(Array.from(answers(), rowId));
    let lastText = "",
      lastProgress = "",
      delivered = false,
      sawDelta = false;
    let previousFrame: number | undefined;
    function inView(el: HTMLElement) {
      if (!el.checkVisibility({ checkOpacity: true, visibilityProperty: true })) return false;
      const bounds = el.closest("[data-conversation-scroller]")?.getBoundingClientRect();
      const rect = el.getBoundingClientRect();
      return rect.bottom > (bounds?.top ?? 0) && rect.top < (bounds?.bottom ?? innerHeight) && rect.width > 0 && rect.height > 0;
    }
    function visible(id: string) {
      if (observed.has(id)) return;
      observed.add(id);
      mark({ phase: "visible", id });
    }
    function sample(now: number) {
      if (!ended && previousFrame !== undefined) frames.push(Math.round((now - previousFrame) * 10) / 10);
      previousFrame = now;
      for (const id of pending) {
        if (observed.has(id)) continue;
        const buttons = document.querySelectorAll<HTMLElement>(`[data-request-row="${CSS.escape(id)}"] [data-request-card] button:enabled`);
        if (Array.from(buttons).some(inView)) visible(id);
      }
      const status = document.querySelector<HTMLElement>("[data-turn-progress] [role=status]");
      const progress = status && inView(status) ? status.textContent : "";
      if (!ended && progress && progress !== lastProgress) mark({ phase: "progress" });
      lastProgress = progress;
      // The live row is replaced by a committed row. Count a text change only once.
      if (sawDelta) {
        const latest = Array.from(answers())
          .filter((el) => !previousRows.has(rowId(el)))
          .at(-1);
        const text = latest && inView(latest) ? latest.innerText.trim() : "";
        if (text && text !== lastText) {
          mark({ phase: "update" });
          lastText = text;
          if (!delivered && expectedText && text === expectedText) {
            delivered = true;
            mark({ phase: "delivery" });
          }
        }
      }
      raf = requestAnimationFrame(sample);
    }
    function submit(event: KeyboardEvent) {
      if (start || event.key !== "Enter" || event.isComposing || event.shiftKey) return;
      start = performance.now();
      raf = requestAnimationFrame(sample);
    }
    document.addEventListener("keydown", submit, true);
    const unsubscribe = window.easyAgent.agent.onEvent(({ event: e }) => {
      if (!start) return;
      switch (e.type) {
        case "request_opened":
          pending.add(e.request.id);
          mark({
            phase: "open",
            id: e.request.id,
            kind: e.request.kind,
            toolId: e.request.kind === "question" ? undefined : (e.request.toolUseId ?? undefined),
          });
          break;
        case "request_resolved":
          pending.delete(e.requestId);
          mark({ phase: "decision", id: e.requestId, kind: e.kind, reason: e.resolution });
          break;
        case "tool_started":
          mark({ phase: "proposal", id: e.toolUseId, name: e.name });
          break;
        case "progress_changed":
          for (const step of e.progress.steps) if (step.state === "running") mark({ phase: "run", id: step.id });
          break;
        case "tool_completed": {
          const cmd = e.name === "Bash" && typeof e.input.command === "string" ? e.input.command.replace(/\\\n/g, "").trim() : null;
          const previous = cmd ? commands.get(cmd) : undefined;
          if (cmd) commands.set(cmd, e.toolUseId);
          mark({ phase: "result", id: e.toolUseId, error: e.result.isError, repeated: !!previous && previous !== e.toolUseId });
          break;
        }
        case "api_retry":
          mark({ phase: "retry" });
          break;
        case "text_delta":
          if (e.text.trim() && !sawDelta) {
            sawDelta = true;
            mark({ phase: "reply" });
          }
          break;
        case "turn_completed":
        case "turn_failed":
          ended = true;
          mark({ phase: "end", error: e.type === "turn_failed", reason: e.type === "turn_completed" ? e.reason : undefined });
          break;
      }
    });
    window.interactionMetrics = {
      marks,
      frames,
      artifact() {
        mark({ phase: "artifact" });
      },
      stop() {
        cancelAnimationFrame(raf);
        document.removeEventListener("keydown", submit, true);
        unsubscribe();
      },
      visible() {
        if (pending.size !== 1) throw new Error("Expected exactly one actionable request on screen");
        visible([...pending][0]!);
      },
    };
  }, expectedText);
  return {
    async verifyArtifact(check: () => boolean) {
      await expect.poll(check, { intervals: [25] }).toBe(true);
      await page.evaluate(() => window.interactionMetrics!.artifact());
    },
    async visible(button: Locator) {
      await expect(button).toBeVisible();
      await expect(button).toBeInViewport();
      await page.evaluate(() => window.interactionMetrics!.visible());
    },
    async finish(scenario: string, probeModel?: string) {
      await page.waitForFunction(() => window.interactionMetrics!.marks.some((m) => m.phase === "end"));
      const { marks, frames } = await page.evaluate(async () => {
        const recorder = window.interactionMetrics!;
        // IPC completion can precede a committed reply by a frame.
        await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        recorder.stop();
        return { marks: recorder.marks, frames: recorder.frames };
      });
      const sent = "requests" in fixture ? fixture.requests.slice(offset) : [];
      const probes = probeModel ? sent.filter((r) => r.body.model === probeModel).length : 0;
      const reviews = sent.filter((r) => (r.body.tool_choice as { name?: string } | undefined)?.name === "classify_result").length;
      const result = {
        source: "electron-fixture",
        startedAt,
        scenario,
        ...summarize(marks, frames),
        main: "streamMs" in fixture ? 1 : sent.length - reviews - probes,
        reviews,
        probes,
        serviceMs: "streamMs" in fixture ? fixture.streamMs() : serviceMs(sent),
        tokenCounts: "countRequests" in fixture ? fixture.countRequests.length - counts : null,
      };
      const file = process.env.INTERACTION_REPORT;
      if (file) {
        mkdirSync(dirname(file), { recursive: true });
        appendFileSync(file, `${JSON.stringify({ ...result, marks, frames })}\n`, { mode: 0o600 });
      }
      console.log("INTERACTION", JSON.stringify(result));
      return result;
    },
  };
}
