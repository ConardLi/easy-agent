import assert from "node:assert/strict";
import { parseBashResult, summarizeTool } from "../ui/utils/toolCardFormat.js";
import { buildTranscriptLines } from "../ui/utils/transcriptLines.js";
import { toolInputPreview } from "../sdk/toolDisplay.js";

const pending = summarizeTool("Skill", {
  skill: "demo:greet",
  args: "Ada",
});
assert.deepEqual(pending, {
  label: "Skill",
  target: "demo:greet Ada",
  stat: undefined,
});

const loaded = summarizeTool(
  "Skill",
  { skill: "demo:greet", args: "Ada" },
  'Loaded skill "demo:greet" (project).\n\nFollow the instructions below.',
);
assert.deepEqual(loaded, {
  label: "Skill",
  target: "demo:greet Ada",
  stat: "loaded",
});

const failed = summarizeTool("Skill", { skill: "missing" }, 'Skill "missing" not found.');
assert.deepEqual(failed, {
  label: "Skill",
  target: "missing",
  stat: undefined,
});

process.stdout.write("Skill tool-card formatting passed.\n");

assert.deepEqual(
  summarizeTool("Save-file", { destination: "new.ts", content: "first\nsecond" }, undefined, {
    kind: "diff",
    summaryKey: "destination",
  }),
  { ...summarizeTool("Write", { file_path: "new.ts", content: "first\nsecond" }), label: "Save-file" },
);
assert.deepEqual(
  summarizeTool("Run_project", { script: "npm test" }, undefined, { kind: "terminal", summaryKey: "script" }),
  { ...summarizeTool("Bash", { command: "npm test" }), label: "Run_project" },
);
assert.deepEqual(
  summarizeTool("Bash", { command: "never execute", detail: "custom result" }, undefined, {
    kind: "unknown",
    summaryKey: "detail",
  } as never),
  { label: "Bash", target: "custom result" },
);
process.stdout.write("Capability tool-card formatting passed.\n");
assert.deepEqual(toolInputPreview('{"destination":"new.ts","content":"first\\nsec'), {
  destination: "new.ts",
  content: "first\nsec",
});
assert.deepEqual(toolInputPreview('{"script":"echo \\"partial'), { script: 'echo "partial' });
assert.deepEqual(toolInputPreview('{"script":"ls","time'), { script: "ls" });
assert.equal(toolInputPreview("[1,2"), undefined);

const header = "Command: example\nRead-only: true\nSandbox: enabled\nExit code: 0";
const audit = "Sandbox denied system probes: sysctl-read kern.iossupportversion ×1\nFull sandbox log: /tmp/audit.log";
for (const stdout of ["", "hello"]) {
  const content = header + "\n" + audit + (stdout ? "\n\nSTDOUT:\n" + stdout : "");
  const parsed = parseBashResult(content);
  assert.equal(parsed.stdout, stdout);
  assert.equal(parsed.stderr, "");
  assert.equal(parsed.sandboxAudit, audit);
  assert.equal(parsed.hadSandboxViolation, false);
  const rows = buildTranscriptLines(
    [
      { role: "assistant", content: [{ type: "tool_use", id: "a", name: "Bash", input: { command: "example" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content }] },
    ],
    120,
  ).join("\n");
  assert.match(rows, /Full sandbox log: \/tmp\/audit\.log/);
  assert.doesNotMatch(rows, /Blocked by sandbox/);
}
const literal = parseBashResult(header + "\n\nSTDOUT:\n" + audit);
assert.equal(literal.sandboxAudit, undefined);
assert.equal(literal.stdout, audit);
