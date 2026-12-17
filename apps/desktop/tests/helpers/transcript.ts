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

/** `turns` rounds of a prompt, a reply with a shell command, its result, and a closing reply: four messages each. */
export function longConversation(turns: number): SeedMessage[] {
  const messages: SeedMessage[] = [];
  for (let i = 1; i <= turns; i++) {
    const id = `toolu_seed_${i}`;
    messages.push({ role: "user", content: `第 ${i} 个问题：检查模块 ${i}` });
    messages.push({
      role: "assistant",
      content: [
        { type: "text", text: `先看一下模块 ${i} 的文件。` },
        { type: "tool_use", id, name: "Bash", input: { command: `ls src/module-${i}`, description: "列出文件" } },
      ],
    });
    messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: id, content: `index.ts\nutil.ts\nmodule-${i}.test.ts` }] });
    const reply =
      i % 5 === 0
        ? `模块 ${i} 有一处可以简化：\n\n\`\`\`ts\nexport function load${i}(path: string) {\n  return readFile(path, "utf8");\n}\n\`\`\`\n\n- 去掉重复的读取\n- 补一个测试\n\n改完以后行为不变。`
        : `模块 ${i} 看完了，没有问题。`;
    messages.push({ role: "assistant", content: reply });
  }
  return messages;
}
