/**
 * Terminal input during a running turn, end to end.
 *
 * Renders the real prompt hook and session hook through a fake TTY, types
 * while a scripted model reply is still pending, and presses Ctrl+T. The
 * message has to reach the model in the same turn, after the tool results
 * and before the next request; queued messages move over the same way.
 *
 * Run: npx tsx src/scripts/test-tui-insert.tsx
 */

import { mkdir, mkdtemp, realpath } from "node:fs/promises";
import { PassThrough } from "node:stream";
import * as os from "node:os";
import * as path from "node:path";
import type React from "react";

const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "easy-agent-tui-insert-")));
const home = path.join(root, "home");
const cwd = path.join(root, "project");
await Promise.all([
  mkdir(path.join(home, ".easy-agent"), { recursive: true }),
  mkdir(path.join(cwd, ".easy-agent"), { recursive: true }),
]);
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.EASY_AGENT_DISABLE_HOOKS = "1";
process.chdir(cwd);

const { createAnthropicFixture, FIXTURE_MODEL } = await import("./fixtures/anthropicFixture.js");
const fixture = createAnthropicFixture();
await fixture.start(home);

const { render, Box, Text } = await import("ink");
const { createAgentRuntime } = await import("../sdk/index.js");
const { useAgentSession } = await import("../ui/hooks/useAgentSession.js");
const { usePromptInput } = await import("../ui/hooks/usePromptInput.js");
const runtime = await createAgentRuntime({ cwd, services: false });

type Session = ReturnType<typeof useAgentSession>;

let passed = 0;
let failed = 0;
function check(label: string, condition: boolean, detail = ""): void {
  if (condition) {
    passed += 1;
    process.stdout.write(`  \u001b[32m✓\u001b[0m ${label}\n`);
  } else {
    failed += 1;
    process.stdout.write(`  \u001b[31m✗ ${label}\u001b[0m${detail ? `\n      ${detail}` : ""}\n`);
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let current: Session | null = null;

function Harness(): React.ReactNode {
  const session = useAgentSession({ runtime, model: FIXTURE_MODEL, onExit: () => {} });
  current = session;
  const prompt = usePromptInput({
    isLoading: session.state.isLoading,
    hasPermissionPrompt: false,
    hasQuestionPrompt: false,
    hasTranscript: false,
    hasCommandPanel: false,
    hasResumePicker: false,
    isPlanExitPrompt: false,
    permissionMode: session.state.permissionMode,
    taskMode: "task",
    onSubmit: session.actions.submit,
    onInsert: session.actions.insert,
    onExit: () => {},
    onInterrupt: () => false,
    onPermissionDecision: () => false,
    onToggleTranscript: () => {},
  });
  return (
    <Box flexDirection="column">
      <Text>{session.state.isLoading ? "busy" : "idle"}</Text>
      {prompt.inserting.map((text) => (
        <Text key={`i:${text}`}>{`${text}  (adding to this turn)`}</Text>
      ))}
      {prompt.queued.map((text) => (
        <Text key={`q:${text}`}>{`${text}  (queued)`}</Text>
      ))}
      <Text>{`> ${prompt.inputValue}`}</Text>
    </Box>
  );
}

async function until(label: string, predicate: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for: ${label}`);
    await sleep(10);
  }
}

async function mount(): Promise<{ stdin: PassThrough; frames: () => string; unmount: () => void }> {
  current = null;
  let captured = "";
  const stdout = new PassThrough();
  stdout.on("data", (chunk) => {
    captured += chunk.toString();
  });
  Object.assign(stdout, { columns: 100, rows: 30, isTTY: true });
  const stdin = new PassThrough();
  Object.assign(stdin, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  const instance = render(<Harness />, {
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream,
    debug: true,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  // The engine is created asynchronously; `pluginPreview` throws this exact
  // message until it exists, so it serves as a probe with no side effects.
  const deadline = Date.now() + 15_000;
  for (;;) {
    await until("session mounted", () => current !== null);
    const ready = await current!.actions.pluginPreview("probe@none").then(
      () => true,
      (error: unknown) => !(error instanceof Error && error.message === "Plugin manager is not ready."),
    );
    if (ready) break;
    if (Date.now() > deadline) throw new Error("Timed out waiting for the session engine");
    await sleep(10);
  }
  return {
    stdin,
    frames: () => captured,
    unmount: () => {
      instance.unmount();
      instance.cleanup();
    },
  };
}

const lastMessages = (index: number) => JSON.stringify(fixture.requests[index]?.messages ?? []);
const keeps = (text: string) =>
  current!.state.messages.some((message) => message.role === "user" && JSON.stringify(message.content).includes(text));

async function typedLine(): Promise<void> {
  const ui = await mount();
  try {
    fixture.script([
      { kind: "tool", name: "Glob", input: { pattern: "**/*.md", path: "." }, delayMs: 400 },
      { kind: "text", text: "Skipped vendor." },
    ]);
    const first = fixture.requests.length;
    ui.stdin.write("List the docs.");
    await sleep(30);
    ui.stdin.write("\r");
    await until("first model request", () => fixture.requests.length > first);
    ui.stdin.write("Skip the vendor folder.");
    await sleep(30);
    ui.stdin.write("\x14");
    await sleep(40);
    check(
      "Ctrl+T clears the prompt and shows the message as joining this turn",
      ui.frames().includes("Skip the vendor folder.  (adding to this turn)"),
    );
    await until("turn finished", () => current!.state.isLoading === false && fixture.remaining() === 0);
    await sleep(80);
    check("the turn made exactly two model requests", fixture.requests.length === first + 2);
    check("the first request does not carry it", !lastMessages(first).includes("Skip the vendor folder."));
    const second = lastMessages(first + 1);
    check(
      "the next request carries it after the tool results",
      second.includes("tool_result") && second.indexOf("tool_result") < second.indexOf("Skip the vendor folder."),
      second.slice(-300),
    );
    check("nothing was queued for a later turn", !ui.frames().includes("(queued)"));
  } finally {
    ui.unmount();
  }
}

async function queuedMessages(): Promise<void> {
  const ui = await mount();
  try {
    fixture.script([
      { kind: "tool", name: "Glob", input: { pattern: "**/*.ts", path: "." }, delayMs: 400 },
      { kind: "text", text: "Covered both." },
    ]);
    const first = fixture.requests.length;
    ui.stdin.write("Find the sources.");
    await sleep(30);
    ui.stdin.write("\r");
    await until("first model request", () => fixture.requests.length > first);
    ui.stdin.write("Ignore tests too.");
    await sleep(30);
    ui.stdin.write("\r");
    await sleep(40);
    check("Enter during a turn queues the message", ui.frames().includes("Ignore tests too.  (queued)"));
    ui.stdin.write("\x14");
    await sleep(40);
    check(
      "Ctrl+T on an empty prompt moves the queued message into the turn",
      ui.frames().includes("Ignore tests too.  (adding to this turn)"),
    );
    await until("turn finished", () => current!.state.isLoading === false && fixture.remaining() === 0);
    await sleep(200);
    check("no second turn starts for it", fixture.requests.length === first + 2);
    const second = lastMessages(first + 1);
    check(
      "the queued message reached the next request after the tool results",
      second.indexOf("tool_result") !== -1 && second.indexOf("tool_result") < second.indexOf("Ignore tests too."),
    );
    check("the conversation keeps the inserted message", keeps("Ignore tests too."));
  } finally {
    ui.unmount();
  }
}

try {
  await typedLine();
  await queuedMessages();
} catch (error) {
  failed += 1;
  process.stdout.write(`  \u001b[31m✗ ${error instanceof Error ? error.stack : String(error)}\u001b[0m\n`);
} finally {
  await runtime.dispose();
  await fixture.close();
}

process.stdout.write(`\nTUI insert: ${passed} passed, ${failed} failed.\n`);
process.exit(failed === 0 ? 0 : 1);
