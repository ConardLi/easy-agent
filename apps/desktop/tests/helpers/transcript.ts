import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { Prefs } from "../../src/shared/contract";
import type { AgentWorld } from "./agent";
import { launchApp } from "./app";

export type SeedMessage = { role: "user" | "assistant"; content: unknown };

/**
 * Write a saved conversation where the Agent keeps the project's transcripts
 * (`~/.easy-agent/projects/<name>-<hash of the path>/`), and a workspace list
 * that reopens it at startup.
 */
export function seedTranscript(world: AgentWorld, options: { sessionId: string; model: string; messages: SeedMessage[] }) {
  const { sessionId, model, messages } = options;
  const name = basename(world.project).toLowerCase();
  const project = `${name}-${createHash("sha256").update(world.project).digest("hex").slice(0, 16)}`;
  const dir = join(world.home, ".easy-agent", "projects", project);
  mkdirSync(dir, { recursive: true });
  const transcript = join(dir, `${sessionId}.jsonl`);
  const now = new Date().toISOString();
  const records = [
    { type: "session_meta", sessionId, cwd: world.project, startedAt: now, model },
    ...messages.map((message) => ({ type: "message", timestamp: now, role: message.role, message })),
  ];
  writeFileSync(transcript, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
  const userData = mkdtempSync(join(tmpdir(), "easy-agent-recovery-"));
  writeFileSync(
    join(userData, "workspaces.json"),
    JSON.stringify({
      activeId: "recovery-workspace",
      workspaces: [
        {
          id: "recovery-workspace",
          path: world.project,
          name: basename(world.project),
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
    userData,
    sessionId,
    launch: (prefs: Partial<Prefs> = { theme: "light" }, env: Record<string, string> = {}) => launchApp({ userData, env: { ...world.env, ...env }, prefs }),
  };
}
