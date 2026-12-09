import assert from "node:assert/strict";
import { summarizeTool } from "../ui/utils/toolCardFormat.js";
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
