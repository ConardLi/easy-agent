import { expect, type Locator, type Page } from "@playwright/test";
import { serviceTimes, type AnthropicFixture, type RecordedRequest } from "../../../../src/scripts/fixtures/anthropicFixture";

type Stamp = {
  at: number;
  phase: "open" | "visible" | "decision" | "proposal" | "run" | "result" | "reply" | "end" | "retry";
  id?: string;
  name?: string;
  error?: boolean;
  reason?: string;
  repeated?: boolean;
};
type Recorder = { marks: Stamp[]; visible: () => void; stop: () => void };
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

export function summarize(marks: Stamp[]) {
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
  return {
    actionMs: 0,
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
export async function measure(page: Page, fixture: AnthropicFixture) {
  const offset = fixture.requests.length,
    counts = fixture.countRequests.length;
  await page.evaluate(() => {
    window.interactionMetrics?.stop();
    const marks: Stamp[] = [];
    const pending = new Set<string>();
    const commands = new Map<string, string>();
    const start = performance.now();
    const mark = (m: Omit<Stamp, "at">) => marks.push({ ...m, at: Math.round(performance.now() - start) });
    const stop = window.easyAgent.agent.onEvent(({ event: e }) => {
      switch (e.type) {
        case "request_opened":
          pending.add(e.request.id);
          mark({ phase: "open", id: e.request.id });
          break;
        case "request_resolved":
          pending.delete(e.requestId);
          mark({ phase: "decision", id: e.requestId });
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
          if (e.text.trim()) mark({ phase: "reply" });
          break;
        case "turn_completed":
        case "turn_failed":
          mark({ phase: "end", error: e.type === "turn_failed", reason: e.type === "turn_completed" ? e.reason : undefined });
          break;
      }
    });
    window.interactionMetrics = {
      marks,
      stop,
      visible() {
        if (pending.size !== 1) throw new Error("Expected exactly one actionable request on screen");
        mark({ phase: "visible", id: [...pending][0] });
      },
    };
  });
  return {
    async visible(button: Locator) {
      await expect(button).toBeVisible();
      await expect(button).toBeInViewport();
      await page.evaluate(() => window.interactionMetrics!.visible());
    },
    async finish(scenario: string, probeModel?: string) {
      await page.waitForFunction(() => window.interactionMetrics!.marks.some((m) => m.phase === "end"));
      const marks = await page.evaluate(() => {
        const recorder = window.interactionMetrics!;
        recorder.stop();
        return recorder.marks;
      });
      const sent = fixture.requests.slice(offset);
      const probes = probeModel ? sent.filter((r) => r.body.model === probeModel).length : 0;
      const reviews = sent.filter((r) => (r.body.tool_choice as { name?: string } | undefined)?.name === "classify_result").length;
      const result = {
        scenario,
        ...summarize(marks),
        main: sent.length - reviews - probes,
        reviews,
        probes,
        serviceMs: serviceMs(sent),
        tokenCounts: fixture.countRequests.length - counts,
      };
      console.log("INTERACTION", JSON.stringify(result));
      return result;
    },
  };
}
