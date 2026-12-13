/**
 * `trace.level: full`: request bodies, model output, and stream events in the
 * session's record file, redacted, against local fixture providers.
 *
 * - Recording does not change what is sent: requests at `summary` and `full`
 *   are byte-identical.
 * - Multi-turn sessions on the Anthropic, OpenAI Chat, and Gemini protocols:
 *   every request rebuilt from the file equals the body the provider
 *   received, byte for byte; cache markers and cache usage match; the
 *   recorded output equals what the provider streamed; stream events are
 *   kept.
 * - Content is written once per hash: a message repeated by later requests
 *   costs no second line.
 * - Credentials (the profile's key and headers, sensitive fields, known
 *   secret formats) never reach the file; images become their size and hash;
 *   a value over the size limit keeps its head and is flagged.
 * - The file survives a restart and the resumed session appends to it; the
 *   content budget is honoured; a file that cannot be written leaves the
 *   session working and is counted.
 * - `EASY_AGENT_DEBUG_STREAM` still writes its log and warns that it is
 *   deprecated.
 *
 * Run: node --import tsx src/scripts/test-trace-full.ts
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "easy-agent-trace-full-")));
const home = path.join(root, "home");
const cwd = path.join(root, "project");
await Promise.all([mkdir(path.join(home, ".easy-agent"), { recursive: true }), mkdir(cwd, { recursive: true })]);
for (const key of Object.keys(process.env)) {
  if (/^(?:ANTHROPIC_|EASY_AGENT_|OPENAI_|GEMINI_|GOOGLE_)/.test(key)) delete process.env[key];
}
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.EASY_AGENT_DISABLE_HOOKS = "1";
process.env.EASY_AGENT_MAX_RETRIES = "0";
process.chdir(cwd);

const API_KEY = "sk-ant-fixturekey-0123456789abcdefghij";
const HEADER_SECRET = "hdr-secret-value-4242";
const AWS_KEY = "AKIAABCDEFGHIJKLMNOP";
const GITHUB_TOKEN = `ghp_${"a1B2c3D4e5".repeat(4)}`;
const PASSWORD = "hunter2-correct-horse";
await writeFile(path.join(cwd, "notes.txt"), "plain notes body\n");

const { createAnthropicFixture, FIXTURE_MODEL } = await import("./fixtures/anthropicFixture.js");
type RecordedRequest = import("./fixtures/anthropicFixture.js").RecordedRequest;
const fixture = createAnthropicFixture();
await fixture.start(home);

const sdk = await import("../sdk/index.js");
const storage = await import("../session/storage.js");
const { resetSettingsCache } = await import("../config/sources.js");
const { flushRequestTraces, traceWriteStats, setTraceContentBudget } = await import("../trace/traceStore.js");
const { redactValue, redactText, redactHeaders, redactEndpoint } = await import("../trace/redact.js");
const { rebuildBody, MAX_BLOB_BYTES } = await import("../trace/content.js");
type ContentBlob = import("../trace/content.js").ContentBlob;
type RequestRecord = import("../trace/requestTrace.js").RequestRecord;
type AgentRuntime = import("../sdk/index.js").AgentRuntime;

const userSettings = path.join(home, ".easy-agent", "settings.json");
const digest = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

const anthropicProfile = {
  protocol: "anthropic",
  model: FIXTURE_MODEL,
  baseURL: fixture.baseURL,
  apiKey: API_KEY,
  headers: { "x-tenant": HEADER_SECRET },
};

async function setUserSettings(settings: Record<string, unknown>): Promise<void> {
  await writeFile(
    userSettings,
    `${JSON.stringify(
      {
        model: FIXTURE_MODEL,
        harnesses: { full: { trace: { level: "full" } } },
        ...settings,
        models: { [FIXTURE_MODEL]: anthropicProfile, ...(settings.models as object | undefined) },
      },
      null,
      2,
    )}\n`,
  );
  resetSettingsCache();
}

async function withRuntime<T>(harness: string | undefined, fn: (runtime: AgentRuntime) => Promise<T>): Promise<T> {
  const runtime = await sdk.createAgentRuntime({
    cwd,
    trust: "session",
    services: false,
    logger: { warn() {}, error() {} },
    ...(harness ? { harness: { name: harness } } : {}),
  });
  try {
    return await fn(runtime);
  } finally {
    await runtime.dispose();
  }
}

type Line = Record<string, unknown> & { type: string };

async function traceText(sessionId: string): Promise<string> {
  await flushRequestTraces();
  return readFile(await storage.getTracePath(cwd, sessionId), "utf8");
}

async function traceLines(sessionId: string): Promise<Line[]> {
  return (await traceText(sessionId))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Line);
}

function blobsOf(lines: Line[]): Map<string, ContentBlob> {
  const blobs = new Map<string, ContentBlob>();
  for (const line of lines) {
    if (line.type !== "content") continue;
    const blob = line as unknown as ContentBlob;
    if (!blobs.has(blob.hash)) blobs.set(blob.hash, blob);
  }
  return blobs;
}

const requestsOf = (lines: Line[]) =>
  lines.filter((line) => line.type === "request") as unknown as Array<RequestRecord & Line>;

const countMarkers = (json: string) => json.split('"cache_control"').length - 1;

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

/** A local OpenAI Chat or Gemini endpoint that answers each request with the next scripted stream. */
function scriptedProvider(): {
  url: () => string;
  bodies: string[];
  headers: Array<IncomingMessage["headers"]>;
  script: (streams: string[][]) => void;
  start: () => Promise<void>;
  close: () => void;
} {
  const bodies: string[] = [];
  const headers: Array<IncomingMessage["headers"]> = [];
  let queue: string[][] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      bodies.push(Buffer.concat(chunks).toString("utf8"));
      headers.push(request.headers);
      const next = queue.shift();
      if (!next) {
        response.writeHead(500, { "content-type": "application/json" });
        response.end('{"error":{"message":"no scripted reply"}}');
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(next.join(""));
    });
  });
  return {
    url: () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    bodies,
    headers,
    script: (streams) => {
      queue = [...streams];
    },
    start: () => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)),
    close: () => server.close(),
  };
}

const chunk = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;

try {
  console.log("\n[1] what is sent");

  await check("requests are byte-identical at summary and full", async () => {
    await setUserSettings({});
    const run = async (harness: string | undefined) => {
      const start = fixture.requests.length;
      await withRuntime(harness, async (runtime) => {
        const session = await runtime.createSession({ permissionMode: "auto" });
        fixture.script([
          { kind: "tool", name: "Read", input: { file_path: path.join(cwd, "notes.txt") } },
          { kind: "text", text: "Read it." },
        ]);
        await session.send("Read notes.txt");
        await session.close();
      });
      return fixture.requests
        .slice(start)
        .map((request) => JSON.stringify(request.body).replace(/toolu_\d+/g, "toolu_N"));
    };
    const summary = await run(undefined);
    const full = await run("full");
    assert.equal(summary.length, 2);
    assert.deepEqual(full, summary);
  });

  console.log("\n[2] Anthropic");

  let anthropicSession = "";
  let anthropicReceived: RecordedRequest[] = [];
  await check("every request rebuilds to the body the provider received, with its output and events", async () => {
    const start = fixture.requests.length;
    await withRuntime("full", async (runtime) => {
      const session = await runtime.createSession({ permissionMode: "auto" });
      anthropicSession = session.id;
      fixture.script([
        { kind: "tool", name: "Read", input: { file_path: path.join(cwd, "notes.txt") }, cache: { read: 4, write: 2 } },
        { kind: "text", text: "First answer.", cache: { read: 6 } },
      ]);
      await session.send("Read notes.txt please");
      fixture.script([{ kind: "text", text: "Second answer." }]);
      await session.send("And once more");
      await session.close();
    });
    anthropicReceived = fixture.requests.slice(start);
    assert.equal(anthropicReceived.length, 3);
    const lines = await traceLines(anthropicSession);
    const blobs = blobsOf(lines);
    const requests = requestsOf(lines);
    assert.equal(requests.length, 3);
    for (const [index, record] of requests.entries()) {
      const received = anthropicReceived[index]!;
      const content = record.content!;
      assert.ok(content, "a full record carries content");
      assert.equal(content.redactions, 0, "nothing to redact in this conversation");
      const rebuilt = rebuildBody(content, (hash) => blobs.get(hash));
      assert.ok(rebuilt, "every content line is present");
      const json = JSON.stringify(rebuilt);
      assert.equal(json, JSON.stringify(received.body), `request ${index} rebuilds byte for byte`);
      assert.equal(Buffer.byteLength(json), received.bodyBytes, "same size as received");
      assert.equal(content.bodyHash, digest(json), "bodyHash is the hash of the text sent");
      assert.equal(countMarkers(json), record.params.cacheMarkers, "cache markers as sent");
      assert.ok(countMarkers(json) > 0, "the main loop marks the prompt for caching");
      // The x-api-key is added by the client; headers set by Easy Agent are kept, the profile's redacted.
      const output = blobs.get(content.output!)!.value as Array<Record<string, unknown>>;
      if (index < 2) {
        const next = anthropicReceived[index + 1]!.messages as Array<{ role: string; content: unknown }>;
        const assistant = next.filter((message) => message.role === "assistant").at(-1)!;
        assert.deepEqual(output, assistant.content, "the output is the assistant message sent back");
      } else {
        assert.deepEqual(output, [{ type: "text", text: "Second answer." }]);
      }
      const events = blobs.get(content.events!)!.value as Array<{ type: string }>;
      assert.equal(events[0]!.type, "message_start");
      assert.equal(events.at(-1)!.type, "message_stop");
    }
    assert.equal(requests[0]!.result!.usage.cache_read_input_tokens, 4);
    assert.equal(requests[0]!.result!.usage.cache_creation_input_tokens, 2);
    assert.equal(requests[1]!.result!.usage.cache_read_input_tokens, 6);
    assert.equal(requests[0]!.result!.stopReason, "tool_use");
  });

  await check("content is written once per hash: repeated messages cost no second line", async () => {
    const lines = await traceLines(anthropicSession);
    const hashes = lines.filter((line) => line.type === "content").map((line) => line.hash as string);
    assert.equal(new Set(hashes).size, hashes.length, "no content line is written twice");
    const requests = requestsOf(lines);
    const first = requests[0]!.content!.body.find(([key]) => key === "messages")![1] as { items: string[] };
    const third = requests[2]!.content!.body.find(([key]) => key === "messages")![1] as { items: string[] };
    assert.ok(third.items.length > first.items.length);
    // Text blocks are compared without their cache markers, which move to the latest message.
    const system = requests.map(
      (record) => (record.content!.body.find(([key]) => key === "system")![1] as { blob: string }).blob,
    );
    assert.equal(new Set(system).size, 1, "one system prompt line for three requests");
  });

  console.log("\n[3] translated protocols");

  await check(
    "OpenAI Chat: multi-turn bodies rebuild byte for byte; output, cache usage, and stream events",
    async () => {
      const provider = scriptedProvider();
      await provider.start();
      try {
        await setUserSettings({
          models: {
            oai: {
              protocol: "openai-chat",
              model: "gpt-fixture",
              baseURL: `${provider.url()}/v1`,
              apiKey: API_KEY,
              protocolOptions: { "openai-chat": { promptCacheKey: true } },
            },
          },
        });
        provider.script([
          [
            chunk({
              id: "c1",
              choices: [
                {
                  index: 0,
                  delta: {
                    role: "assistant",
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_1",
                        type: "function",
                        function: {
                          name: "Read",
                          arguments: JSON.stringify({ file_path: path.join(cwd, "notes.txt") }),
                        },
                      },
                    ],
                  },
                },
              ],
            }),
            chunk({ id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }),
            chunk({
              id: "c1",
              choices: [],
              usage: { prompt_tokens: 40, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 32 } },
            }),
            "data: [DONE]\n\n",
          ],
          [
            chunk({ id: "c2", choices: [{ index: 0, delta: { role: "assistant", content: "Chat answer." } }] }),
            chunk({ id: "c2", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
            chunk({ id: "c2", choices: [], usage: { prompt_tokens: 50, completion_tokens: 2 } }),
            "data: [DONE]\n\n",
          ],
        ]);
        let id = "";
        await withRuntime("full", async (runtime) => {
          const session = await runtime.createSession({ model: "oai", permissionMode: "auto" });
          id = session.id;
          await session.send("Read notes.txt");
          await session.close();
        });
        assert.equal(provider.bodies.length, 2);
        const lines = await traceLines(id);
        const blobs = blobsOf(lines);
        const requests = requestsOf(lines);
        assert.equal(requests.length, 2);
        for (const [index, record] of requests.entries()) {
          const content = record.content!;
          const json = JSON.stringify(rebuildBody(content, (hash) => blobs.get(hash)));
          assert.equal(json, provider.bodies[index], `request ${index} rebuilds to the wire body`);
          assert.equal(content.bodyHash, digest(provider.bodies[index]!));
          assert.equal(record.wireBytes, Buffer.byteLength(provider.bodies[index]!));
          assert.equal(content.endpoint, `${provider.url()}/v1/chat/completions`);
          assert.equal(content.headers!.authorization, "[redacted]", "the credential header keeps its name only");
          assert.ok(JSON.parse(json).prompt_cache_key, "the cache key is part of the body");
          assert.ok(blobs.get(content.events!), "provider stream events are kept");
        }
        const toolOutput = blobs.get(requests[0]!.content!.output!)!.value as Array<{ type: string; name?: string }>;
        assert.deepEqual(
          toolOutput.map((block) => [block.type, block.name]),
          [["tool_use", "Read"]],
        );
        assert.deepEqual(blobs.get(requests[1]!.content!.output!)!.value, [{ type: "text", text: "Chat answer." }]);
        assert.equal(requests[0]!.result!.usage.cache_read_input_tokens, 32);
        assert.equal(requests[1]!.result!.usage.cache_read_input_tokens, undefined);
      } finally {
        provider.close();
      }
    },
  );

  await check("Gemini: multi-turn bodies rebuild byte for byte; output, cache usage, and stream events", async () => {
    const provider = scriptedProvider();
    await provider.start();
    try {
      await setUserSettings({
        models: {
          gem: { protocol: "gemini", model: "gemini-fixture", baseURL: `${provider.url()}/v1beta`, apiKey: API_KEY },
        },
      });
      provider.script([
        [
          chunk({
            responseId: "g1",
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [
                    {
                      functionCall: { name: "Read", args: { file_path: path.join(cwd, "notes.txt") }, id: "call_g1" },
                      thoughtSignature: "SIG-1",
                    },
                  ],
                },
                finishReason: "STOP",
              },
            ],
            usageMetadata: { promptTokenCount: 60, candidatesTokenCount: 4, cachedContentTokenCount: 48 },
          }),
        ],
        [
          chunk({
            responseId: "g2",
            candidates: [{ content: { role: "model", parts: [{ text: "Gemini answer." }] }, finishReason: "STOP" }],
            usageMetadata: { promptTokenCount: 70, candidatesTokenCount: 2 },
          }),
        ],
      ]);
      let id = "";
      await withRuntime("full", async (runtime) => {
        const session = await runtime.createSession({ model: "gem", permissionMode: "auto" });
        id = session.id;
        await session.send("Read notes.txt");
        await session.close();
      });
      assert.equal(provider.bodies.length, 2);
      const lines = await traceLines(id);
      const blobs = blobsOf(lines);
      const requests = requestsOf(lines);
      for (const [index, record] of requests.entries()) {
        const content = record.content!;
        const json = JSON.stringify(rebuildBody(content, (hash) => blobs.get(hash)));
        assert.equal(json, provider.bodies[index], `request ${index} rebuilds to the wire body`);
        assert.equal(content.bodyHash, digest(provider.bodies[index]!));
        assert.equal(content.headers!["x-goog-api-key"], "[redacted]");
        assert.ok(content.endpoint!.endsWith(":streamGenerateContent?alt=[redacted]"), content.endpoint);
      }
      const output = blobs.get(requests[0]!.content!.output!)!.value as Array<Record<string, unknown>>;
      assert.equal(output[0]!.type, "tool_use");
      assert.equal(output[0]!.name, "Read");
      assert.deepEqual(blobs.get(requests[1]!.content!.output!)!.value, [{ type: "text", text: "Gemini answer." }]);
      assert.equal(requests[0]!.result!.usage.cache_read_input_tokens, 48);
      // The tool call went back to the provider in the second request, signature included.
      assert.ok(provider.bodies[1]!.includes("SIG-1"));
    } finally {
      provider.close();
      await setUserSettings({});
    }
  });

  console.log("\n[4] redaction and limits");

  let redactedSession = "";
  await check(
    "credentials, sensitive fields, and known secret formats never reach the file; images are left out",
    async () => {
      const image = Buffer.alloc(4096, 7).toString("base64");
      await writeFile(
        path.join(cwd, "config.json"),
        JSON.stringify({ password: PASSWORD, note: `token ${GITHUB_TOKEN}`, aws: AWS_KEY }),
      );
      await withRuntime("full", async (runtime) => {
        const session = await runtime.createSession({ permissionMode: "auto" });
        redactedSession = session.id;
        fixture.script([
          { kind: "tool", name: "Read", input: { file_path: path.join(cwd, "config.json"), password: PASSWORD } },
          { kind: "text", text: `Your key ${AWS_KEY} is exposed; use Bearer ${"x".repeat(24)}` },
        ]);
        await session.send(`Check this. My key is ${API_KEY} and header ${HEADER_SECRET}`, {
          images: [{ mimeType: "image/png", data: image }],
        });
        await session.close();
      });
      const text = await traceText(redactedSession);
      for (const secret of [API_KEY, HEADER_SECRET, AWS_KEY, GITHUB_TOKEN, PASSWORD, image.slice(0, 200)]) {
        assert.ok(!text.includes(secret), `${secret.slice(0, 12)}… is not in the file`);
      }
      const lines = text
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Line);
      const requests = requestsOf(lines);
      const total = requests.reduce((sum, record) => sum + record.content!.redactions, 0);
      const omitted = requests.reduce((sum, record) => sum + record.content!.omitted, 0);
      assert.ok(total >= 5, `redactions counted (${total})`);
      assert.ok(omitted >= 1, "the image is left out");
      assert.ok(text.includes("[redacted:aws_access_key]"));
      assert.ok(
        text.includes("[omitted image/png") || text.includes("[omitted data:"),
        "the image keeps its size and hash",
      );
      assert.ok(text.includes("Bearer [redacted]"));
      // A redacted body no longer rebuilds to the hash of what was sent.
      const blobs = blobsOf(lines);
      const rebuilt = JSON.stringify(rebuildBody(requests[0]!.content!, (hash) => blobs.get(hash)));
      assert.notEqual(digest(rebuilt), requests[0]!.content!.bodyHash);
      // The transcript itself is not changed by the record.
      const transcript = await readFile((await storage.getSessionPaths(cwd, redactedSession)).transcriptPath, "utf8");
      assert.ok(transcript.includes(PASSWORD), "only the record is redacted");
    },
  );

  await check("the record file is private", async () => {
    if (process.platform === "win32") return;
    const mode = (await stat(await storage.getTracePath(cwd, redactedSession))).mode & 0o777;
    assert.equal(mode, 0o600);
  });

  await check("a value over the size limit keeps its head and is flagged", async () => {
    let id = "";
    await withRuntime("full", async (runtime) => {
      const session = await runtime.createSession({ permissionMode: "auto" });
      id = session.id;
      fixture.script([{ kind: "text", text: "Big." }]);
      await session.send(`Summarize: ${"y".repeat(MAX_BLOB_BYTES + 1024)}`);
      await session.close();
    });
    const lines = await traceLines(id);
    const cut = lines.filter((line) => line.type === "content" && line.truncated === true);
    const [record] = requestsOf(lines);
    assert.equal(cut.length, 1, "the long message is cut");
    assert.equal(record!.content!.truncated, 1);
    assert.equal(Buffer.byteLength(cut[0]!.head as string), 64 * 1024);
    assert.ok((cut[0]!.bytes as number) > MAX_BLOB_BYTES, "the size as sent is kept");
    assert.equal(
      rebuildBody(record!.content!, (hash) => blobsOf(lines).get(hash)),
      null,
      "a cut body does not rebuild",
    );
  });

  await check("the redactor covers credential values, sensitive keys, headers, endpoints, and secret formats", () => {
    const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEabc\n-----END RSA PRIVATE KEY-----";
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
    const slack = "xoxb-123456789012-abcdefABCDEF";
    const google = `AIza${"B".repeat(35)}`;
    const text = `pem ${pem} jwt ${jwt} slack ${slack} google ${google} API_KEY=plainvalue123 key ${API_KEY}`;
    const result = redactText(text, { secrets: [API_KEY] });
    for (const secret of [pem, jwt, slack, google, "plainvalue123", API_KEY]) {
      assert.ok(!result.value.includes(secret), `${secret.slice(0, 10)}… redacted`);
    }
    assert.ok(result.value.includes("API_KEY=[redacted]"), "the name of an assignment stays");
    assert.equal(result.redactions, 6);
    // Ordinary text and short values are left alone.
    assert.equal(redactText("the task-runner keys are max_tokens and cache_control").redactions, 0);
    const value = redactValue({ apiKey: "abc", nested: { client_secret: "x", max_tokens: 5, input_tokens: 3 } });
    assert.deepEqual(value.value, {
      apiKey: "[redacted]",
      nested: { client_secret: "[redacted]", max_tokens: 5, input_tokens: 3 },
    });
    const headers = redactHeaders(
      { authorization: "Bearer abc", "content-type": "application/json", "x-tenant": "t", "x-goog-api-key": "g" },
      { "x-tenant": "t" },
    );
    assert.deepEqual(headers.value, {
      authorization: "[redacted]",
      "content-type": "application/json",
      "x-tenant": "[redacted]",
      "x-goog-api-key": "[redacted]",
    });
    assert.equal(
      redactEndpoint("https://h.example/v1/m:go?alt=sse&key=secret"),
      "https://h.example/v1/m:go?alt=[redacted]&key=[redacted]",
    );
    const image = redactValue({
      type: "image",
      source: { type: "base64", media_type: "image/png", data: "A".repeat(400) },
    });
    assert.equal(image.omitted, 1);
    assert.match((image.value.source as { data: string }).data, /^\[omitted data: 400 bytes, sha256 [0-9a-f]{16}\]$/);
    const url = redactValue({ url: `data:image/jpeg;base64,${"B".repeat(400)}` });
    assert.match(url.value.url, /^\[omitted image\/jpeg: /);
  });

  console.log("\n[5] storage");

  await check("a restarted process reads the file and the resumed session appends to it", async () => {
    const before = requestsOf(await traceLines(anthropicSession)).length;
    await withRuntime("full", async (runtime) => {
      const session = await runtime.resumeSession(anthropicSession, { permissionMode: "auto" });
      fixture.script([{ kind: "text", text: "Resumed." }]);
      await session.send("Again after restart");
      await session.close();
    });
    const lines = await traceLines(anthropicSession);
    const requests = requestsOf(lines);
    assert.equal(requests.length, before + 1);
    assert.equal(lines.filter((line) => line.type === "trace_meta").length, 1, "one meta line");
    const blobs = blobsOf(lines);
    const last = requests.at(-1)!;
    const rebuilt = JSON.stringify(rebuildBody(last.content!, (hash) => blobs.get(hash)));
    assert.equal(rebuilt, JSON.stringify(fixture.requests.at(-1)!.body));
  });

  await check("the content budget stops content lines and marks the request", async () => {
    // A record file already at the budget: later requests keep their summary only.
    const BUDGET = 64 * 1024;
    setTraceContentBudget(BUDGET);
    let id = "";
    try {
      await withRuntime("full", async (runtime) => {
        const session = await runtime.createSession({ permissionMode: "auto" });
        id = session.id;
        await writeFile(
          await storage.getTracePath(cwd, id),
          `${JSON.stringify({ type: "trace_meta", version: 1, sessionId: id })}\n${" ".repeat(BUDGET)}\n`,
        );
        fixture.script([{ kind: "text", text: "Over budget." }]);
        await session.send("Hello");
        await session.close();
      });
    } finally {
      setTraceContentBudget(undefined);
    }
    const tail = (await traceText(id)).slice(BUDGET);
    const lines = tail
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as Line);
    const requests = requestsOf(lines);
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.content!.skipped, "budget");
    assert.equal(lines.filter((line) => line.type === "content").length, 0, "no content line past the budget");
    assert.ok(requests[0]!.content!.bodyHash, "the request still names the body it sent");
  });

  await check("a file that cannot be written leaves the session working and is counted", async () => {
    let id = "";
    let reply = "";
    await withRuntime("full", async (runtime) => {
      const session = await runtime.createSession({ permissionMode: "auto" });
      id = session.id;
      // A directory where the file should be: every platform refuses to open it for appending.
      await mkdir(await storage.getTracePath(cwd, id), { recursive: true });
      fixture.script([{ kind: "text", text: "Still fine." }]);
      const result = await session.send("Hello");
      reply = result.reason ?? "";
      await session.close();
    });
    assert.equal(reply, "completed");
    const stats = traceWriteStats({ cwd, sessionId: id });
    assert.ok(stats.failedWrites >= 1, "the failed write is counted");
    assert.ok(stats.dropped >= 1);
    await rm(await storage.getTracePath(cwd, id), { recursive: true, force: true });
  });

  console.log("\n[6] the stream debug log");

  await check("EASY_AGENT_DEBUG_STREAM still writes its log and warns once that it is deprecated", async () => {
    const warnings: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    process.env.EASY_AGENT_DEBUG_STREAM = "1";
    const { installConfigurationEnvironment } = await import("../config/environment.js");
    installConfigurationEnvironment(process.env);
    try {
      const { writeStreamDebug } = await import("../utils/streamDebug.js");
      writeStreamDebug("check", { ok: true });
      writeStreamDebug("check", { ok: true });
    } finally {
      delete process.env.EASY_AGENT_DEBUG_STREAM;
      installConfigurationEnvironment(process.env);
      console.error = original;
    }
    const log = await readFile(path.join(home, ".easy-agent", "stream-debug.log"), "utf8");
    assert.equal(log.trim().split("\n").length, 2);
    assert.equal(warnings.filter((line) => line.includes("EASY_AGENT_DEBUG_STREAM is deprecated")).length, 1);
  });

  console.log(`\nFull request records: ${passed} passed, 0 failed.`);
} finally {
  await fixture.close();
  process.chdir(os.tmpdir());
  await rm(root, { recursive: true, force: true });
}
