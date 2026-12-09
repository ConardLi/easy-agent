import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Prefs } from "../../src/shared/contract";
import type { AgentWorld } from "./agent";
import { launchApp } from "./app";

/** A real historical transcript and the startup pointer to it, all in the test home. */
export function seedSessionRecovery(world: AgentWorld) {
  const sessionId = "11111111-1111-4111-8111-111111111111";
  const project = `demo-project-${createHash("sha256").update(world.project).digest("hex").slice(0, 16)}`;
  const dir = join(world.home, ".easy-agent", "projects", project);
  mkdirSync(dir, { recursive: true });
  const transcript = join(dir, `${sessionId}.jsonl`);
  const now = new Date().toISOString();
  const records = [
    { type: "session_meta", sessionId, cwd: world.project, startedAt: now, model: "gpt5-M" },
    { type: "message", timestamp: now, role: "user", message: { role: "user", content: "检查这个项目" } },
    { type: "message", timestamp: now, role: "assistant", message: { role: "assistant", content: "历史消息仍然保留。" } },
  ];
  writeFileSync(transcript, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
  const original = readFileSync(transcript, "utf8");
  const userData = mkdtempSync(join(tmpdir(), "easy-agent-recovery-"));
  writeFileSync(
    join(userData, "workspaces.json"),
    JSON.stringify({
      activeId: "recovery-workspace",
      workspaces: [
        {
          id: "recovery-workspace",
          path: world.project,
          name: "demo-project",
          color: "#e5487a",
          addedAt: Date.now(),
          openedAt: Date.now(),
          lastSessionId: sessionId,
          pinnedSessions: [],
        },
      ],
    }),
  );
  return {
    transcript,
    original,
    userData,
    sessionId,
    launch: (prefs: Partial<Prefs> = { theme: "light" }) => launchApp({ userData, env: world.env, prefs }),
  };
}
