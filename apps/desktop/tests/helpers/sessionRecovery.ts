import { readFileSync } from "node:fs";
import type { AgentWorld } from "./agent";
import { seedTranscript } from "./transcript";

/** A real historical transcript and the startup pointer to it, all in the test home. */
export function seedSessionRecovery(world: AgentWorld) {
  const seeded = seedTranscript(world, {
    sessionId: "11111111-1111-4111-8111-111111111111",
    model: "gpt5-M",
    messages: [
      { role: "user", content: "检查这个项目" },
      { role: "assistant", content: "历史消息仍然保留。" },
    ],
  });
  return { ...seeded, original: readFileSync(seeded.transcript, "utf8") };
}
