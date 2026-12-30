/**
 * Release verification.
 *
 * Exercises the artifact users actually install: package metadata, product
 * documentation, bundle and source map contents, third-party notices, npm
 * file boundary, tarball contents, isolated installation, installed Headless
 * and interactive startup, command aliases, the installer, and the runtime
 * Node-version gate. No registry access or model credentials are required.
 *
 * Run: npm run test:stage36
 */

import { spawn, spawnSync } from "node:child_process";
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MINIMAL_IDENTITY } from "../harness/presets.js";
import { createAnthropicFixture } from "./fixtures/anthropicFixture.js";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DIST_FILE = path.join(PROJECT_ROOT, "dist", "eagent.js");
const DIST_MAP = `${DIST_FILE}.map`;
const THIRD_PARTY_NOTICES_FILE = "THIRD_PARTY_LICENSES.txt";
const INSTALLER_FILE = path.join(PROJECT_ROOT, "install.sh");
const NPM = process.platform === "win32" ? "npm.cmd" : "npm";
const FIXTURE_MODEL = "release-fixture-model";
const FIXTURE_REPLY = "release fixture reply";

let passed = 0;
let failed = 0;

function section(title: string): void {
  process.stdout.write(`\n\u001b[1m${title}\u001b[0m\n`);
}

function assert(condition: unknown, label: string, detail?: string): void {
  if (condition) {
    passed++;
    process.stdout.write(`  \u001b[32m✓\u001b[0m ${label}\n`);
    return;
  }

  failed++;
  process.stdout.write(`  \u001b[31m✗ ${label}\u001b[0m${detail ? `\n    ${detail}` : ""}\n`);
}

interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

function run(command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): CommandResult {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? PROJECT_ROOT,
    env: options.env ?? process.env,
    encoding: "utf-8",
    stdio: "pipe",
  });

  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error,
  };
}

function runAsync(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<CommandResult> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), options.timeoutMs ?? 30_000);
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.once("error", (error) => {
      clearTimeout(timer);
      resolve({ status: null, stdout, stderr, error });
    });
    child.once("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

function parseNpmJson<T>(result: CommandResult, label: string): T | undefined {
  if (result.status !== 0) {
    assert(false, label, result.stderr || result.error?.message || `exit ${String(result.status)}`);
    return undefined;
  }

  try {
    return JSON.parse(result.stdout) as T;
  } catch (error) {
    assert(false, label, `invalid npm JSON: ${(error as Error).message}`);
    return undefined;
  }
}

interface PackResult {
  filename: string;
  files: Array<{ path: string; mode: number; size: number }>;
}

async function collectProductionSources(root: string): Promise<string[]> {
  const entries = await fs.readdir(root, { withFileTypes: true });
  const files: string[] = [];

  for (const entry of entries) {
    if (entry.name === "scripts") continue;
    const absolute = path.join(root, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectProductionSources(absolute)));
    } else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) {
      files.push(absolute);
    }
  }

  return files;
}

async function collectFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    const absolute = path.join(root, entry.name);
    if (entry.isDirectory()) files.push(...(await collectFiles(absolute)));
    else files.push(absolute);
  }
  return files;
}

const SECRET_PATTERNS: Array<[string, RegExp]> = [
  ["Anthropic key", /sk-ant-[A-Za-z0-9_-]{20,}/],
  ["OpenAI key", /\bsk-(?:proj-)?[A-Za-z0-9]{32,}/],
  ["GitHub token", /\bgh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{50,}/],
  ["Google API key", /AIza[0-9A-Za-z_-]{35}/],
  ["Slack token", /xox[abprs]-[A-Za-z0-9-]{10,}/],
  ["AWS access key", /\bAKIA[0-9A-Z]{16}\b/],
  ["npm token", /\bnpm_[A-Za-z0-9]{36}\b/],
  ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
];

const CREDENTIAL_NAME = /(?:^|_)(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|TOKEN|SECRET|PASSWORD|CREDENTIALS?)$/i;

/** Credential values present on this machine; only their names are ever reported. */
async function localSecretValues(): Promise<Map<string, string>> {
  const values = new Map<string, string>();
  const remember = (name: string, value: string | undefined) => {
    const trimmed = value?.trim().replace(/^["']|["']$/g, "");
    if (trimmed && trimmed.length >= 12) values.set(name, trimmed);
  };

  const dotenv = await fs.readFile(path.join(PROJECT_ROOT, ".env"), "utf8").catch(() => "");
  for (const line of dotenv.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (match) remember(`.env:${match[1]}`, match[2]);
  }
  for (const [name, value] of Object.entries(process.env)) {
    if (CREDENTIAL_NAME.test(name)) remember(`env:${name}`, value);
  }
  return values;
}

function isolatedCliEnv(home: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["PATH", "SYSTEMROOT", "SystemRoot", "TEMP", "TMP", "TMPDIR", "LANG", "TERM"]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  env.PATH = `${path.dirname(process.execPath)}${path.delimiter}${env.PATH ?? ""}`;
  return {
    ...env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    NO_COLOR: "1",
    FORCE_COLOR: "0",
    ...extra,
  };
}

function sse(type: string, value: unknown): string {
  return `event: ${type}\ndata: ${JSON.stringify(value)}\n\n`;
}

async function startFixtureProvider(): Promise<{
  baseURL: string;
  requests: () => number;
  close: () => Promise<void>;
}> {
  let count = 0;
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      count++;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(
        [
          sse("message_start", {
            type: "message_start",
            message: {
              id: "msg_release",
              type: "message",
              role: "assistant",
              model: FIXTURE_MODEL,
              content: [],
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 5, output_tokens: 0 },
            },
          }),
          sse("content_block_start", {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          }),
          sse("content_block_delta", {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: FIXTURE_REPLY },
          }),
          sse("content_block_stop", { type: "content_block_stop", index: 0 }),
          sse("message_delta", {
            type: "message_delta",
            delta: { stop_reason: "end_turn", stop_sequence: null },
            usage: { output_tokens: 3 },
          }),
          sse("message_stop", { type: "message_stop" }),
        ].join(""),
      );
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    baseURL: `http://127.0.0.1:${port}`,
    requests: () => count,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

const PTY_HELPER =
  "import pty, sys\nstatus = pty.spawn(sys.argv[1:])\nsys.exit(status >> 8 if status & 0xff == 0 else 1)\n";

/** Starts the installed CLI in a real pseudo-terminal, accepts the trust prompt, and exits with Ctrl+D. */
async function runInteractiveStartup(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{ trustPrompt: boolean; banner: boolean; exitCode: number | null; screen: string }> {
  const child = spawn("python3", ["-c", PTY_HELPER, command], {
    cwd,
    env: { ...env, TERM: "xterm-256color" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let output = "";
  const screen = () => output.replace(/\u001b\[[0-9;?]*[A-Za-z]|\u001b\][^\u0007]*\u0007/g, "");
  child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
  child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
  child.stdin.on("error", () => {});
  const closed = new Promise<number | null>((resolve) => {
    child.once("close", (code) => resolve(code));
    child.once("error", () => resolve(null));
  });
  const waitFor = async (text: string, timeoutMs = 15_000): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (screen().includes(text)) return true;
      if (child.exitCode !== null) return false;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return false;
  };

  const trustPrompt = await waitFor("Do you trust the files in this folder?");
  // The dialog paints before Ink attaches its input handler, so an Enter sent
  // on the first frame can be dropped. Resend it until the REPL appears; an
  // extra Enter on the empty prompt is a no-op.
  const acceptKeys = trustPrompt ? setInterval(() => child.stdin.write("\r"), 500) : undefined;
  if (trustPrompt) child.stdin.write("\r");
  const banner = trustPrompt && (await waitFor("Type a message to start")) && (await waitFor("? for shortcuts"));
  clearInterval(acceptKeys);
  // Ink attaches its input handler after the first frame; resend Ctrl+D until
  // the REPL exits so a slow first render does not swallow the keystroke.
  const exitKeys = banner ? setInterval(() => child.stdin.write("\u0004"), 500) : undefined;
  const timeout = setTimeout(() => child.kill("SIGKILL"), 10_000);
  const exitCode = await closed;
  clearTimeout(timeout);
  clearInterval(exitKeys);
  return { trustPrompt, banner, exitCode, screen: screen().slice(-2_000) };
}

const packageJson = JSON.parse(await fs.readFile(path.join(PROJECT_ROOT, "package.json"), "utf-8")) as {
  name: string;
  version: string;
  description?: string;
  keywords?: string[];
  license?: string;
  bin: Record<string, string>;
  files: string[];
  dependencies?: Record<string, string>;
  engines?: { node?: string };
  repository?: unknown;
  homepage?: string;
  bugs?: unknown;
};

const ROADMAP_WORDING =
  /\b(?:[Ss]tage|[Pp]hase)\s+\d|阶段\s*\d|\brebuil[dt]\b|from scratch|\b[Cc]lone\b|\b[Tt]utorials?\b|\b[Tt]eaching\b|复刻|教学|教程/;

section("[1] package contract");
assert(packageJson.name === "eagent", "package name is eagent");
assert(
  JSON.stringify(packageJson.bin) === JSON.stringify({ eagent: "dist/eagent.js", "easy-agent": "dist/eagent.js" }),
  "only eagent and easy-agent are registered",
);
assert(
  JSON.stringify(packageJson.dependencies ?? {}) === JSON.stringify({ "@anthropic-ai/sandbox-runtime": "0.0.76" }),
  "runtime dependencies are explicit and version-pinned",
);
assert(packageJson.engines?.node === ">=22", "Node engine is >=22");
assert(packageJson.license === "MIT", "package license is MIT");
assert(Boolean(packageJson.repository), "repository metadata exists");
assert(Boolean(packageJson.homepage), "homepage metadata exists");
assert(Boolean(packageJson.bugs), "bugs metadata exists");
assert(
  Boolean(packageJson.description) && !ROADMAP_WORDING.test(packageJson.description ?? ""),
  "npm description describes the product, not how it was built",
  packageJson.description,
);
assert(
  (packageJson.keywords ?? []).length >= 5 &&
    !(packageJson.keywords ?? []).some((keyword) => ROADMAP_WORDING.test(keyword)),
  "npm keywords describe product capabilities",
  (packageJson.keywords ?? []).join(", "),
);

section("[2] product documentation");
for (const readme of ["README.md", "README.zh-CN.md"]) {
  const text = await fs.readFile(path.join(PROJECT_ROOT, readme), "utf8");
  const roadmapLines = text.split("\n").filter((line) => /\b[Ss]tage\s+\d|阶段\s*\d|step\/step\d/.test(line));
  assert(roadmapLines.length === 0, `${readme} carries no roadmap stage progress`, roadmapLines.join(" | "));
  assert(text.includes("docs/learning-path.md"), `${readme} links the learning path document`);

  const brokenLinks: string[] = [];
  for (const match of text.matchAll(/\]\((?!https?:|mailto:|#)([^)\s]+)\)/g)) {
    const target = match[1]!.split("#")[0]!;
    if (
      target &&
      !(await fs.access(path.join(PROJECT_ROOT, target)).then(
        () => true,
        () => false,
      ))
    ) {
      brokenLinks.push(target);
    }
  }
  assert(brokenLinks.length === 0, `${readme} relative links resolve`, brokenLinks.join(", "));
}

section("[3] bundle contract");
const [bundle, bundleStat, mapText] = await Promise.all([
  fs.readFile(DIST_FILE, "utf-8"),
  fs.stat(DIST_FILE),
  fs.readFile(DIST_MAP, "utf-8"),
]);
const sourceMap = JSON.parse(mapText) as { sources: string[]; sourcesContent?: unknown };
assert(bundle.startsWith("#!/usr/bin/env node\n"), "bundle starts with a Node shebang");
assert((bundleStat.mode & constants.S_IXUSR) !== 0, "bundle is executable");
assert(bundleStat.size > 0, "bundle is non-empty");
assert(sourceMap.sources.length > 0, "source map lists bundled sources");
assert(sourceMap.sourcesContent === undefined, "source map does not embed source text");
assert(
  sourceMap.sources.every(
    (source) => !path.isAbsolute(source) && !/^(?:[A-Za-z]:[\\/]|file:)/.test(source) && !source.startsWith("../../"),
  ),
  "source map paths stay relative to the package",
  sourceMap.sources
    .filter((source) => path.isAbsolute(source) || source.startsWith("../../"))
    .slice(0, 5)
    .join(", "),
);
assert(
  !sourceMap.sources.some((source) => source.startsWith("../src/scripts/")),
  "test and smoke scripts are not bundled",
);

for (const bundleFile of ["dist/eagent.js", "dist/sdk.js", "dist/sdk-experimental.js"]) {
  const bundleHygiene = run(process.execPath, [
    "--import",
    "tsx",
    "scripts/check-source-hygiene.ts",
    "--bundle",
    bundleFile,
  ]);
  assert(
    bundleHygiene.status === 0,
    `${bundleFile} carries no roadmap, reference, or tutorial markers`,
    (bundleHygiene.stdout + bundleHygiene.stderr).trim().split("\n").slice(-12).join("\n    "),
  );
}
const sdkMap = JSON.parse(await fs.readFile(path.join(PROJECT_ROOT, "dist", "sdk.js.map"), "utf-8")) as {
  sources: string[];
};
assert(
  !sdkMap.sources.some((source) => /\/ui\/|node_modules\/(?:ink|react)\//.test(source)),
  "the SDK bundle leaves out the terminal UI",
);
const buildPaths = [PROJECT_ROOT, os.homedir()].filter((value) => value.length > 1);
for (const [label, text] of [
  ["bundle", bundle],
  ["source map", mapText],
] as const) {
  assert(!buildPaths.some((value) => text.includes(value)), `${label} contains no absolute build-machine paths`);
}

const versionResult = run(process.execPath, [DIST_FILE, "--version"]);
assert(versionResult.status === 0, "built --version exits successfully", versionResult.stderr);
assert(versionResult.stdout.trim() === `eagent ${packageJson.version}`, "built --version matches package.json");

const helpResult = run(process.execPath, [DIST_FILE, "--help"]);
assert(helpResult.status === 0, "built --help exits successfully", helpResult.stderr);
assert(helpResult.stdout.includes("eagent [options]"), "help documents the eagent command");
assert(!helpResult.stdout.includes("\n  agent [options]"), "help does not advertise the retired agent command");

const productionSources = await collectProductionSources(path.join(PROJECT_ROOT, "src"));
const hardcodedVersionFiles: string[] = [];
for (const source of productionSources) {
  if ((await fs.readFile(source, "utf-8")).includes(`"${packageJson.version}"`)) {
    hardcodedVersionFiles.push(path.relative(PROJECT_ROOT, source));
  }
}
assert(
  hardcodedVersionFiles.length === 0,
  "release version is not hard-coded in production source",
  hardcodedVersionFiles.join(", "),
);

section("[4] third-party licenses");
const noticesCheck = run(process.execPath, ["--import", "tsx", "scripts/third-party-notices.ts", "--check"]);
assert(
  noticesCheck.status === 0,
  `${THIRD_PARTY_NOTICES_FILE} covers every bundled package with a permitted license`,
  (noticesCheck.stdout + noticesCheck.stderr).trim(),
);
process.stdout.write(`    ${noticesCheck.stdout.trim()}\n`);

section("[5] npm package boundary");
const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "eagent-release-"));
const cacheDir = path.join(tempRoot, "npm-cache");
const packDir = path.join(tempRoot, "pack");
const extractDir = path.join(tempRoot, "extract");
const installPrefix = path.join(tempRoot, "prefix");
const cliHome = path.join(tempRoot, "home");
const cliProject = path.join(tempRoot, "project");
await Promise.all(
  [cacheDir, packDir, extractDir, installPrefix, cliHome, cliProject].map((dir) => fs.mkdir(dir, { recursive: true })),
);

try {
  const npmEnv: NodeJS.ProcessEnv = { ...process.env, npm_config_cache: cacheDir };
  // `npm publish --dry-run` exports its config into lifecycle scripts. If that
  // flag leaks into the nested install below, npm reports success without
  // creating the prefix and this verification tests nothing. Each nested npm
  // command declares its own dry-run behavior explicitly, so remove the outer
  // lifecycle setting here.
  delete npmEnv.npm_config_dry_run;
  delete npmEnv.NPM_CONFIG_DRY_RUN;
  const dryRun = parseNpmJson<PackResult[]>(
    run(NPM, ["pack", "--dry-run", "--json", "--ignore-scripts"], { env: npmEnv }),
    "npm pack --dry-run succeeds",
  );

  const packedFiles = dryRun?.[0]?.files.map((file) => file.path).sort() ?? [];
  // The SDK and experimental entries share public types. The declaration build
  // puts them in content-addressed chunks named after a source module; each
  // chunk must ship, and nothing else may.
  const entryDeclarations = ["dist/sdk.d.ts", "dist/sdk-experimental.d.ts"];
  const sharedDeclarations = packedFiles.filter(
    (file) => /^dist\/[A-Za-z0-9_]+-[A-Za-z0-9_-]+\.d\.ts$/.test(file) && !entryDeclarations.includes(file),
  );
  const referenced = new Set<string>();
  for (const entry of entryDeclarations) {
    const declaration = await fs.readFile(path.join(PROJECT_ROOT, entry), "utf8");
    const localImports = [...declaration.matchAll(/from\s+["'](\.\/[^"']+)["']/g)].map(
      (match) => `dist/${match[1]!.slice(2).replace(/\.js$/, ".d.ts")}`,
    );
    for (const file of localImports) referenced.add(file);
    assert(
      localImports.length > 0 && localImports.every((file) => sharedDeclarations.includes(file)),
      `${path.basename(entry)} references only packaged shared declarations`,
      localImports.join(", "),
    );
  }
  assert(
    sharedDeclarations.length > 0 && sharedDeclarations.every((file) => referenced.has(file)),
    "every packaged shared declaration is referenced by an SDK entry",
    sharedDeclarations.join(", "),
  );
  const expectedFiles = [
    "LICENSE",
    "README.md",
    "README.zh-CN.md",
    `dist/${THIRD_PARTY_NOTICES_FILE}`,
    "dist/eagent.js",
    "dist/eagent.js.map",
    "dist/sdk-experimental.d.ts",
    "dist/sdk-experimental.js",
    "dist/sdk-experimental.js.map",
    "dist/sdk.d.ts",
    "dist/sdk.js",
    "dist/sdk.js.map",
    "package.json",
    ...sharedDeclarations,
  ].sort();
  assert(
    JSON.stringify(packedFiles) === JSON.stringify(expectedFiles),
    "tarball contains only release files",
    packedFiles.join(", "),
  );

  const pack = parseNpmJson<PackResult[]>(
    run(NPM, ["pack", "--json", "--ignore-scripts", "--pack-destination", packDir], { env: npmEnv }),
    "npm pack succeeds",
  );
  const tarball = pack?.[0]?.filename ? path.join(packDir, pack[0].filename) : undefined;
  assert(Boolean(tarball), "npm reports the generated tarball");

  if (tarball) {
    const extract = run("tar", ["-xzf", tarball, "-C", extractDir]);
    assert(extract.status === 0, "tarball extracts", extract.stderr);
    const packageRoot = path.join(extractDir, "package");
    const extracted = (await collectFiles(packageRoot)).map((file) =>
      path.relative(packageRoot, file).split(path.sep).join("/"),
    );
    const forbidden = extracted.filter((file) =>
      /(?:^|\/)\.env(?:\.|$)|\.jsonl$|\.log$|\.err$|\.tgz$|^(?:src|step|scripts|docs|node_modules)\/|(?:^|\/)\.(?:easy-agent|claude|git)\//.test(
        file,
      ),
    );
    assert(forbidden.length === 0, "tarball has no env files, sessions, logs, or source trees", forbidden.join(", "));

    const secretValues = await localSecretValues();
    const patternHits: string[] = [];
    const valueHits = new Set<string>();
    for (const file of extracted) {
      const text = await fs.readFile(path.join(packageRoot, file), "utf8");
      for (const [label, pattern] of SECRET_PATTERNS) if (pattern.test(text)) patternHits.push(`${file}: ${label}`);
      for (const [name, value] of secretValues) if (text.includes(value)) valueHits.add(`${file}: ${name}`);
    }
    assert(patternHits.length === 0, "tarball contains no token-shaped strings", patternHits.join(", "));
    assert(
      valueHits.size === 0,
      `tarball contains none of ${secretValues.size} local credential value(s)`,
      [...valueHits].join(", "),
    );

    const install = run(NPM, ["install", "-g", "--ignore-scripts", "--prefix", installPrefix, tarball], {
      env: npmEnv,
    });
    assert(install.status === 0, "tarball installs in an isolated global prefix", install.stderr);

    const binDir = path.join(installPrefix, process.platform === "win32" ? "" : "bin");
    const commandSuffix = process.platform === "win32" ? ".cmd" : "";
    const eagentBin = path.join(binDir, `eagent${commandSuffix}`);
    const longBin = path.join(binDir, `easy-agent${commandSuffix}`);
    const retiredBin = path.join(binDir, `agent${commandSuffix}`);

    const [eagentExists, longExists, retiredExists] = await Promise.all([
      fs.access(eagentBin).then(
        () => true,
        () => false,
      ),
      fs.access(longBin).then(
        () => true,
        () => false,
      ),
      fs.access(retiredBin).then(
        () => true,
        () => false,
      ),
    ]);
    assert(eagentExists, "installed eagent command exists");
    assert(longExists, "installed easy-agent command exists");
    assert(!retiredExists, "retired agent command is absent");

    const installedPackage = path.join(installPrefix, "lib", "node_modules", "eagent");
    const sandboxRuntimePackage = path.join(
      installedPackage,
      "node_modules",
      "@anthropic-ai",
      "sandbox-runtime",
      "package.json",
    );
    const sandboxRuntimeInstalled = await fs.access(sandboxRuntimePackage).then(
      () => true,
      () => false,
    );
    assert(sandboxRuntimeInstalled, "installed package includes the sandbox runtime dependency");

    // `eagent/sdk` resolves through the package exports map to a loadable module.
    const sdkProject = path.join(tempRoot, "sdk-consumer");
    await fs.mkdir(path.join(sdkProject, "node_modules"), { recursive: true });
    await fs.writeFile(path.join(sdkProject, "package.json"), JSON.stringify({ type: "module" }));
    await fs.symlink(installedPackage, path.join(sdkProject, "node_modules", "eagent"), "junction");
    const sdkImport = run(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        "const sdk = await import('eagent/sdk'); console.log(typeof sdk.createAgentRuntime, sdk.SESSION_PROTOCOL_VERSION);",
      ],
      { cwd: sdkProject },
    );
    assert(
      sdkImport.status === 0 && sdkImport.stdout.trim() === "function 1",
      "installed package exposes the session SDK as eagent/sdk",
      sdkImport.stderr || sdkImport.stdout,
    );
    const experimentalImport = run(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        [
          "const sdk = await import('eagent/sdk');",
          "const experimental = await import('eagent/sdk/experimental');",
          "const names = Object.keys(experimental);",
          "const same = names.length === 19 && names.every((name) => typeof sdk[name] === 'function' && experimental[name] === sdk[name]);",
          "console.log(typeof experimental.listHarnesses, same, '__experimental' in sdk);",
        ].join(" "),
      ],
      { cwd: sdkProject },
    );
    assert(
      experimentalImport.status === 0 && experimentalImport.stdout.trim() === "function true false",
      "eagent/sdk/experimental loads and exports eagent/sdk's own functions (one module instance)",
      experimentalImport.stderr || experimentalImport.stdout,
    );

    // The tool API: runtime exports, declarations, and the example.
    const toolApi = run(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        [
          "const { createAgentRuntime, defineTool, isAgentSdkError } = await import('eagent/sdk');",
          "const base = { description: 'x', inputSchema: { type: 'object' }, capabilities: {}, call: () => 'x' };",
          "const tool = defineTool({ ...base, name: 'Ping', readOnly: true });",
          "let invalid = false; try { defineTool({ ...base, name: 'mcp__x__y' }); } catch (error) { invalid = isAgentSdkError(error, 'tool'); }",
          "let conflict = false; try { await createAgentRuntime({ cwd: process.cwd(), services: false, tools: [defineTool({ ...base, name: 'Read' })] }); } catch (error) { conflict = isAgentSdkError(error, 'tool'); }",
          "const runtime = await createAgentRuntime({ cwd: process.cwd(), services: false, tools: [tool] });",
          "const item = (await runtime.getInventory()).tools.find((entry) => entry.name === 'Ping');",
          "await runtime.dispose();",
          "console.log(Object.isFrozen(tool), invalid, conflict, item.source, item.readOnly);",
        ].join(" "),
      ],
      { cwd: sdkProject, env: isolatedCliEnv(path.join(tempRoot, "sdk-home")) },
    );
    assert(
      toolApi.status === 0 && toolApi.stdout.trim() === "true true true sdk true",
      "installed eagent/sdk defines tools and the runtime registers them",
      toolApi.stderr || toolApi.stdout,
    );

    // The compaction strategy API.
    const compactionApi = run(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        [
          "const { createAgentRuntime, defineCompactionStrategy, isAgentSdkError } = await import('eagent/sdk');",
          "const strategy = defineCompactionStrategy({ id: 'tail', compact: (context) => ({ summary: 's', messages: [] }) });",
          "let invalid = false; try { defineCompactionStrategy({ id: 'summary', compact: () => ({}) }); } catch (error) { invalid = isAgentSdkError(error, 'compaction'); }",
          "let forged = false; try { await createAgentRuntime({ cwd: process.cwd(), services: false, compaction: { id: 'x', description: '' } }); } catch (error) { forged = isAgentSdkError(error, 'compaction'); }",
          "const runtime = await createAgentRuntime({ cwd: process.cwd(), services: false, compaction: strategy });",
          "await runtime.dispose();",
          "console.log(Object.isFrozen(strategy), strategy.id, invalid, forged);",
        ].join(" "),
      ],
      { cwd: sdkProject, env: isolatedCliEnv(path.join(tempRoot, "sdk-home")) },
    );
    assert(
      compactionApi.status === 0 && compactionApi.stdout.trim() === "true tail true true",
      "installed eagent/sdk defines compaction strategies and the runtime takes only defined ones",
      compactionApi.stderr || compactionApi.stdout,
    );

    // The permission step API.
    const stepApi = run(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        [
          "const { createAgentRuntime, definePermissionStep, isAgentSdkError } = await import('eagent/sdk');",
          "const step = definePermissionStep({ id: 'no-push', before: 'deny-rules', decide: () => undefined });",
          "let invalid = false; try { definePermissionStep({ id: 'x', replace: 'deny-rules', decide: () => undefined }); } catch (error) { invalid = isAgentSdkError(error, 'permission_step'); }",
          "let conflict = false; try { await createAgentRuntime({ cwd: process.cwd(), services: false, permissionSteps: [step, step] }); } catch (error) { conflict = isAgentSdkError(error, 'permission_step'); }",
          "const runtime = await createAgentRuntime({ cwd: process.cwd(), services: false, permissionSteps: [step] });",
          "const item = (await runtime.getInventory()).permissionSteps.find((entry) => entry.name === 'no-push');",
          "await runtime.dispose();",
          "console.log(Object.isFrozen(step), invalid, conflict, item.source, item.order.default);",
        ].join(" "),
      ],
      { cwd: sdkProject, env: isolatedCliEnv(path.join(tempRoot, "sdk-home")) },
    );
    assert(
      stepApi.status === 0 && stepApi.stdout.trim() === "true true true sdk 5",
      "installed eagent/sdk defines permission steps and the runtime installs them",
      stepApi.stderr || stepApi.stdout,
    );

    const hookApi = run(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        [
          "const { createAgentRuntime, defineHook, isAgentSdkError } = await import('eagent/sdk');",
          "const seen = [];",
          "const hook = defineHook({ id: 'ended', event: 'session.end', run: (event) => { seen.push(Object.isFrozen(event)); } });",
          "let invalid = false; try { defineHook({ id: 'x', event: 'nope', run: () => {} }); } catch (error) { invalid = isAgentSdkError(error, 'hook'); }",
          "let conflict = false; try { await createAgentRuntime({ cwd: process.cwd(), services: false, hooks: [hook, hook] }); } catch (error) { conflict = isAgentSdkError(error, 'hook'); }",
          "const runtime = await createAgentRuntime({ cwd: process.cwd(), services: false, hooks: [hook] });",
          "await runtime.createSession({ persist: false });",
          "await runtime.dispose();",
          "console.log(Object.isFrozen(hook), invalid, conflict, seen.join(','));",
        ].join(" "),
      ],
      { cwd: sdkProject, env: isolatedCliEnv(path.join(tempRoot, "sdk-home")) },
    );
    assert(
      hookApi.status === 0 && hookApi.stdout.trim() === "true true true true",
      "installed eagent/sdk defines hooks and dispose() delivers session.end",
      hookApi.stderr || hookApi.stdout,
    );

    const harnessApi = run(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        [
          "const { createAgentRuntime, defineHarness, definePromptSection, isAgentSdkError } = await import('eagent/sdk');",
          "const base = defineHarness({ name: 'base', spec: { tools: { exclude: ['WebSearch'] } }, promptSections: [definePromptSection({ name: 'style', text: 'Be brief.' })] });",
          "const child = defineHarness({ name: 'child', extends: base, description: 'Child.' });",
          "let invalid = false; try { defineHarness({ name: 'x', spec: { nope: 1 } }); } catch (error) { invalid = isAgentSdkError(error, 'harness'); }",
          "const runtime = await createAgentRuntime({ cwd: process.cwd(), services: false, harness: child });",
          "const inventory = await runtime.getInventory();",
          "const section = inventory.codeComponents.find((item) => item.id === 'prompt_section:style');",
          "const resolved = await runtime.getHarness();",
          "await runtime.dispose();",
          "console.log(Object.isFrozen(child), invalid, child.extends, section?.source, section?.harness, resolved.values['tools.exclude']?.source);",
        ].join(" "),
      ],
      { cwd: sdkProject, env: isolatedCliEnv(path.join(tempRoot, "sdk-home")) },
    );
    assert(
      harnessApi.status === 0 && harnessApi.stdout.trim() === "true true default sdk base harness",
      "installed eagent/sdk defines harnesses with inheritance and the runtime reports their components",
      harnessApi.stderr || harnessApi.stdout,
    );

    await fs.writeFile(
      path.join(sdkProject, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          module: "nodenext",
          moduleResolution: "nodenext",
          target: "es2022",
          lib: ["es2022", "dom"],
          types: [],
          strict: true,
          noEmit: true,
          skipLibCheck: true,
        },
        files: ["consumer.ts"],
      }),
    );
    await fs.writeFile(
      path.join(sdkProject, "consumer.ts"),
      [
        'import { type AgentRuntimeOptions, createAgentRuntime } from "eagent/sdk";',
        'import { type DefinedTool, defineTool, type ToolCallResult, type ToolContext, type ToolDefinition } from "eagent/sdk";',
        'import { type DefinedHook, defineHook, type HookContext, type RequestBeforeEvent, type SessionEndEvent } from "eagent/sdk";',
        'import { type DefinedPermissionStep, definePermissionStep, type PermissionStepCall, type PermissionStepContext, type PermissionStepDefinition, type PermissionStepVerdict } from "eagent/sdk";',
        "const tool: DefinedTool = defineTool<{ id: string }>({",
        '  name: "LookupTicket",',
        '  description: "Read a ticket.",',
        '  inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },',
        "  capabilities: { network: true },",
        '  render: "generic",',
        "  readOnly: true,",
        "  async call(input, context) {",
        "    const id: string = input.id;",
        "    const signal: AbortSignal = context.signal;",
        '    const file: string = await context.services.resolveWorkspacePath("a.txt");',
        "    context.services.logger.warn(id + context.cwd + file + String(signal.aborted));",
        "    // @ts-expect-error internal callbacks are not part of the public context",
        "    context.setPermissionMode;",
        "    // @ts-expect-error the input type comes from the type argument",
        "    input.missing;",
        '    const result: ToolCallResult = { content: [{ type: "text", text: id }] };',
        "    return result;",
        "  },",
        "});",
        'const options: AgentRuntimeOptions = { cwd: "/", tools: [tool] };',
        "// @ts-expect-error the handle is read-only",
        'tool.name = "Other";',
        "// @ts-expect-error a definition needs a capability declaration",
        'defineTool({ name: "X", description: "x", inputSchema: { type: "object" }, call: () => "x" });',
        'const base = { name: "X", description: "x", inputSchema: { type: "object" as const }, call: () => "x" };',
        "// @ts-expect-error coordination is reserved for built-in tools",
        "const reserved: ToolDefinition = { ...base, capabilities: { coordination: true } };",
        "// @ts-expect-error a string is not a tool",
        'const wrong: AgentRuntimeOptions = { cwd: "/", tools: ["Read"] };',
        "const context = null as unknown as ToolContext;",
        "// @ts-expect-error the context is read-only",
        'context.cwd = "/tmp";',
        'import { type DefinedContextSource, type DefinedPromptSection, defineContextSource, definePromptSection, type PromptSectionContext } from "eagent/sdk";',
        'const section: DefinedPromptSection = definePromptSection({ name: "policy", after: "environment", text: "Be brief." });',
        "const source: DefinedContextSource = defineContextSource({",
        '  name: "ticket",',
        '  evaluation: "turn",',
        "  maxChars: 500,",
        "  async load(ctx: PromptSectionContext) {",
        "    const signal: AbortSignal = ctx.signal;",
        "    const rendering: boolean = ctx.rendering;",
        "    return ctx.sessionId ?? String(signal.aborted && rendering);",
        "  },",
        "});",
        'const promptOptions: AgentRuntimeOptions = { cwd: "/", promptSections: [section], contextSources: [source] };',
        "// @ts-expect-error a context source is not a prompt section",
        'const swapped: AgentRuntimeOptions = { cwd: "/", promptSections: [source] };',
        "// @ts-expect-error evaluation is session or turn",
        'definePromptSection({ name: "x", text: () => "x", evaluation: "always" });',
        "// @ts-expect-error the handle is read-only",
        "section.maxChars = 10;",
        "void [promptOptions, swapped];",
        "const noPush: DefinedPermissionStep = definePermissionStep({",
        '  id: "no-push",',
        '  before: "deny-rules",',
        "  decide(call: PermissionStepCall, stepContext: PermissionStepContext): PermissionStepVerdict {",
        "    const signal: AbortSignal = stepContext.signal;",
        "    // @ts-expect-error the call is a read-only copy",
        "    call.input.command = 'ls';",
        "    // @ts-expect-error steps get no internal permission callbacks",
        "    stepContext.settings;",
        '    if (call.targets.command?.startsWith("git push") && !signal.aborted) return { behavior: "deny", reason: "no" };',
        '    return call.readOnly ? "allow" : undefined;',
        "  },",
        "});",
        'const withSteps: AgentRuntimeOptions = { cwd: "/", permissionSteps: [noPush] };',
        "// @ts-expect-error only some built-in steps can be replaced",
        'definePermissionStep({ id: "x", replace: "deny-rules", decide: () => undefined });',
        "// @ts-expect-error the handle is read-only",
        'noPush.id = "other";',
        'const stepDefinition: PermissionStepDefinition = { id: "y", after: "no-push", timeoutMs: 100, decide: async () => ({ behavior: "ask" }) };',
        'const audit: DefinedHook<"request.before"> = defineHook({',
        '  id: "audit",',
        '  event: "request.before",',
        "  run(event: Readonly<RequestBeforeEvent>, hookContext: HookContext) {",
        "    const attempt: number = event.attempt;",
        "    const aborted: boolean = hookContext.signal.aborted;",
        "    // @ts-expect-error events are read-only",
        "    event.attempt = attempt + Number(aborted);",
        "    // @ts-expect-error a request.before event has no outcome",
        "    event.outcome;",
        "  },",
        "});",
        'const ended = defineHook({ id: "ended", event: "session.end", run: (event: Readonly<SessionEndEvent>) => void event.sessionId });',
        'const withHooks: AgentRuntimeOptions = { cwd: "/", hooks: [audit, ended] };',
        "// @ts-expect-error not an event",
        'defineHook({ id: "x", event: "turn.start", run: () => {} });',
        "void [createAgentRuntime, options, reserved, wrong, withSteps, stepDefinition, withHooks];",
        "",
      ].join("\n"),
    );
    await fs.writeFile(
      path.join(sdkProject, "compaction.ts"),
      [
        'import type { AgentRuntimeOptions, SessionEvent } from "eagent/sdk";',
        "import {",
        "  type CompactionContext,",
        "  type CompactionReport,",
        "  type CompactionResultInput,",
        "  type DefinedCompactionStrategy,",
        "  defineCompactionStrategy,",
        '} from "eagent/sdk";',
        "const strategy: DefinedCompactionStrategy = defineCompactionStrategy({",
        '  id: "tail",',
        "  async compact(context: CompactionContext): Promise<CompactionResultInput> {",
        '    const trigger: "auto" | "manual" | "reactive" = context.trigger;',
        "    const room: number = context.budget.maxTokens - context.budget.systemPromptTokens;",
        "    const used: number = context.estimateTokens(context.messages);",
        "    const signal: AbortSignal = context.signal;",
        "    // @ts-expect-error the context is read-only",
        "    context.messages = [];",
        "    return { summary: `${trigger} ${room - used} ${signal.aborted}`, messages: context.messages.slice(-2) };",
        "  },",
        "});",
        'const options: AgentRuntimeOptions = { cwd: "/", compaction: strategy };',
        "// @ts-expect-error the handle is read-only",
        'strategy.id = "other";',
        "// @ts-expect-error a strategy returns a summary",
        'defineCompactionStrategy({ id: "x", compact: () => ({ messages: [] }) });',
        "// @ts-expect-error a definition is not a strategy",
        'const wrong: AgentRuntimeOptions = { cwd: "/", compaction: { id: "x", compact: () => ({ summary: "s", messages: [] }) } };',
        "function report(event: SessionEvent): CompactionReport | undefined {",
        '  return event.type === "compacted" ? event.strategy : undefined;',
        "}",
        "void [options, wrong, report];",
        "",
      ].join("\n"),
    );
    await fs.writeFile(
      path.join(sdkProject, "harness.ts"),
      [
        'import type { AgentRuntimeOptions, CodeComponentInventoryItem, RuntimeInventory } from "eagent/sdk";',
        "import {",
        "  type DefinedHarness,",
        "  defineHarness,",
        "  type HarnessDefinitionInput,",
        "  type HarnessModelRoles,",
        "  type PluginExtensionApi,",
        "  type PluginExtensionComponents,",
        '} from "eagent/sdk";',
        'const roles: HarnessModelRoles = { compaction: "small" };',
        'const input: HarnessDefinitionInput = { name: "reviewer", spec: { tools: { exclude: ["WebSearch"] } }, modelRoles: roles };',
        "const reviewer: DefinedHarness = defineHarness(input);",
        'const child = defineHarness({ name: "child", extends: reviewer });',
        'const options: AgentRuntimeOptions = { cwd: "/", harness: child };',
        'const byName: AgentRuntimeOptions = { cwd: "/", harness: { name: "default" } };',
        "const base: string = child.extends;",
        "// @ts-expect-error the handle is read-only",
        'reviewer.name = "other";',
        "// @ts-expect-error extends is an Agent name or a definition",
        'defineHarness({ name: "x", extends: 1 });',
        "function provenance(inventory: RuntimeInventory): string[] {",
        '  return inventory.codeComponents.map((item: CodeComponentInventoryItem) => `${item.id} ${item.source} ${item.pluginId ?? item.harness ?? ""} ${item.hash ?? ""}`);',
        "}",
        "function extension(api: PluginExtensionApi): PluginExtensionComponents {",
        "  const signal: AbortSignal = api.signal;",
        '  const tool = api.defineTool({ name: "Ping", description: "Ping.", inputSchema: { type: "object" }, capabilities: {}, readOnly: true, call: () => String(signal.aborted) });',
        "  return { tools: [tool], dispose: () => undefined };",
        "}",
        "void [options, byName, base, provenance, extension];",
        "",
      ].join("\n"),
    );
    await fs.writeFile(
      path.join(sdkProject, "trace.ts"),
      [
        'import { type AgentRuntime, type AgentSession, isAgentSdkError } from "eagent/sdk";',
        "import type {",
        "  DecisionRecord,",
        "  SubAgentDecisionDetail,",
        "  TraceEntry,",
        "  TraceEvent,",
        "  TracePage,",
        "  TraceQuery,",
        "  TraceRequestSummary,",
        '} from "eagent/sdk";',
        'import { createTraceReader, type TraceReader } from "eagent/sdk";',
        "async function readSaved(sessionId: string): Promise<number> {",
        '  const reader: TraceReader = createTraceReader({ cwd: "/" });',
        "  const latest = (await reader.listSessions(1))[0]?.sessionId ?? sessionId;",
        '  const page: TracePage = await reader.readTrace(latest, { kinds: ["request"], limit: 10 });',
        "  // @ts-expect-error the reader is read-only",
        '  reader.cwd = "/tmp";',
        "  return page.entries.length;",
        "}",
        "void readSaved;",
        "async function read(session: AgentSession, runtime: AgentRuntime, signal: AbortSignal): Promise<string[]> {",
        '  const query: TraceQuery = { kinds: ["request", "decision"], decisionKinds: ["permission", "subagent"], limit: 50, content: true, signal };',
        "  const page: TracePage = await session.getTrace(query);",
        "  const saved: TracePage = await runtime.readTrace(session.id, { cursor: page.cursor });",
        '  const source: "file" | "memory" = saved.source;',
        "  const lines = page.entries.map((entry: TraceEntry) => {",
        '    if (entry.kind === "request") {',
        "      const request: TraceRequestSummary = entry.request;",
        "      const body: Record<string, unknown> | null | undefined = entry.content?.body;",
        "      return `${request.purpose} ${entry.contentStatus} ${body === null}`;",
        "    }",
        '    if (entry.kind === "decision") {',
        "      const decision: DecisionRecord = entry.decision;",
        '      if (decision.kind === "permission") return `${decision.detail.tool} ${decision.outcome}`;',
        '      if (decision.kind === "subagent") {',
        "        const detail: SubAgentDecisionDetail = decision.detail;",
        "        return `${detail.name} ${detail.source} ${detail.harness.hash} ${detail.narrowed.length}`;",
        "      }",
        "      return decision.kind;",
        "    }",
        "    return entry.requestId;",
        "  });",
        "  const stop: () => void = session.subscribeTrace((event: TraceEvent) => {",
        '    if (event.type === "request_started") lines.push(event.request.model + event.sessionId);',
        "  });",
        "  stop();",
        "  try {",
        "    await session.getTrace({ cursor: page.cursor });",
        "  } catch (error) {",
        '    if (isAgentSdkError(error, "trace") || isAgentSdkError(error, "aborted")) lines.push(error.code);',
        "  }",
        "  // @ts-expect-error an unknown entry kind",
        '  await session.getTrace({ kinds: ["prompt"] });',
        "  return [...lines, source];",
        "}",
        "void read;",
        "",
      ].join("\n"),
    );
    // Programs written against eagent/sdk/experimental keep compiling: its
    // functions and types are the ones eagent/sdk exports.
    await fs.writeFile(
      path.join(sdkProject, "compat.ts"),
      [
        'import * as stable from "eagent/sdk";',
        'import * as experimental from "eagent/sdk/experimental";',
        "const define: typeof stable.defineTool = experimental.defineTool;",
        "const harness: typeof stable.defineHarness = experimental.defineHarness;",
        "const load: typeof stable.loadHarnessPackage = experimental.loadHarnessPackage;",
        "const list: typeof stable.listHarnesses = experimental.listHarnesses;",
        "const reader: typeof stable.createTraceReader = experimental.createTraceReader;",
        "const back: typeof experimental.defineHook = stable.defineHook;",
        'const tool: stable.DefinedTool = experimental.defineTool({ name: "Ping", description: "Ping.", inputSchema: { type: "object" }, capabilities: {}, call: () => "pong" });',
        "const page: experimental.TracePage = null as unknown as stable.TracePage;",
        "const api: stable.HarnessPackageApi = null as unknown as experimental.HarnessPackageApi;",
        "const plugin: experimental.PluginExtensionApi = null as unknown as stable.PluginExtensionApi;",
        "void [define, harness, load, list, reader, back, tool, page, api, plugin];",
        "",
      ].join("\n"),
    );
    await fs.writeFile(
      path.join(sdkProject, "tsconfig.json"),
      JSON.stringify({
        ...JSON.parse(await fs.readFile(path.join(sdkProject, "tsconfig.json"), "utf8")),
        files: ["consumer.ts", "compaction.ts", "harness.ts", "trace.ts", "compat.ts"],
      }),
    );
    const typecheck = run(process.execPath, [
      path.join(PROJECT_ROOT, "node_modules", "typescript", "bin", "tsc"),
      "-p",
      sdkProject,
    ]);
    assert(
      typecheck.status === 0,
      "installed eagent/sdk declarations type tool, compaction strategy, permission step, hook, and harness definitions, plugin extensions, their contexts, the runtime options, and trace reads and events; eagent/sdk/experimental declares the same functions and types",
      typecheck.stdout || typecheck.stderr,
    );

    // Every example, as the plain JavaScript it is, type-checks against the installed declarations.
    const EXAMPLE_FILES = [
      "custom-compaction.mjs",
      "custom-tool.mjs",
      "define-harness.mjs",
      "harness-package/agent.mjs",
      "harness-package/test/agent.test.mjs",
      "lifecycle-hook.mjs",
      "minimal-agent.mjs",
      "permission-step.mjs",
      "plugin-extensions/extensions.mjs",
      "prompt-context.mjs",
      "rpc-client.mjs",
      "support-desk/agent.mjs",
      "task-harness/run.mjs",
    ];
    const examplesRoot = path.join(PROJECT_ROOT, "examples");
    const exampleFiles = (await fs.readdir(examplesRoot, { recursive: true }))
      .map((file) => file.split(path.sep).join("/"))
      .filter((file) => file.endsWith(".mjs") && !file.includes("/tickets/"))
      .sort();
    assert(
      JSON.stringify(exampleFiles) === JSON.stringify(EXAMPLE_FILES),
      "every example program is one this check type-checks and runs below",
      exampleFiles.join(", "),
    );
    const examplesCheck = path.join(sdkProject, "examples-check");
    const outsideImports: string[] = [];
    for (const file of exampleFiles) {
      const source = await fs.readFile(path.join(examplesRoot, ...file.split("/")), "utf8");
      // A plugin entry gets everything through its `api`, and so does a Harness
      // package's module; the others use `eagent/sdk`, and a package's test
      // imports its module.
      const allowed =
        file.startsWith("plugin-extensions/") || file === "harness-package/agent.mjs"
          ? (name: string) => name.startsWith("node:")
          : file.startsWith("harness-package/")
            ? (name: string) => name.startsWith("node:") || name === "eagent/sdk" || name === "../agent.mjs"
            : (name: string) => name.startsWith("node:") || name === "eagent/sdk";
      for (const match of source.matchAll(/from\s+"([^"]+)"/g)) {
        if (!allowed(match[1]!)) outsideImports.push(`${file}: ${match[1]}`);
      }
      await fs.mkdir(path.dirname(path.join(examplesCheck, ...file.split("/"))), { recursive: true });
      await fs.writeFile(path.join(examplesCheck, ...file.split("/")), source);
    }
    assert(
      outsideImports.length === 0,
      "examples import only eagent/sdk and Node built-ins; the plugin entry and the Harness package's module only Node built-ins",
      outsideImports.join(", "),
    );
    await fs.writeFile(
      path.join(examplesCheck, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          module: "nodenext",
          moduleResolution: "nodenext",
          target: "es2022",
          lib: ["es2022"],
          typeRoots: [path.join(PROJECT_ROOT, "node_modules", "@types")],
          types: ["node"],
          allowJs: true,
          checkJs: true,
          strict: true,
          noEmit: true,
          skipLibCheck: true,
        },
        include: ["**/*.mjs"],
      }),
    );
    const examplesTypecheck = run(process.execPath, [
      path.join(PROJECT_ROOT, "node_modules", "typescript", "bin", "tsc"),
      "-p",
      examplesCheck,
    ]);
    assert(
      examplesTypecheck.status === 0,
      "every example type-checks (checkJs, strict) against the installed declarations",
      examplesTypecheck.stdout || examplesTypecheck.stderr,
    );

    const exampleHome = path.join(tempRoot, "example-home");
    const exampleProject = path.join(tempRoot, "example-project");
    await fs.mkdir(exampleProject, { recursive: true });
    await fs.writeFile(path.join(exampleProject, "README.md"), "# Example\n\nTwo more lines.");
    const exampleSource = await fs.readFile(path.join(PROJECT_ROOT, "examples", "custom-tool.mjs"), "utf8");
    const specifiers = [...exampleSource.matchAll(/from\s+"([^"]+)"/g)].map((match) => match[1]!);
    assert(
      specifiers.length > 0 && specifiers.every((name) => name.startsWith("node:") || name === "eagent/sdk"),
      "examples/custom-tool.mjs imports only eagent/sdk and Node built-ins",
      specifiers.join(", "),
    );
    await fs.writeFile(path.join(sdkProject, "custom-tool.mjs"), exampleSource);
    const modelFixture = createAnthropicFixture();
    await modelFixture.start(exampleHome);
    try {
      modelFixture.script([
        { kind: "tool", name: "CountLines", input: { path: "README.md" } },
        { kind: "text", text: "README.md has 3 lines." },
      ]);
      const example = await runAsync(process.execPath, [path.join(sdkProject, "custom-tool.mjs"), "Count the lines."], {
        cwd: exampleProject,
        env: isolatedCliEnv(exampleHome),
        timeoutMs: 60_000,
      });
      const offered = (modelFixture.requests[0]?.body.tools as Array<{ name: string }> | undefined) ?? [];
      assert(
        example.status === 0 &&
          example.stdout.includes("README.md has 3 lines.") &&
          example.stdout.includes("[stopped: completed]") &&
          example.stderr.includes("[CountLines] README.md: 3 lines") &&
          offered.some((tool) => tool.name === "CountLines") &&
          JSON.stringify(modelFixture.requests[1]?.messages).includes("README.md: 3 lines"),
        "examples/custom-tool.mjs runs a turn against the installed package and the model calls its tool",
        `${example.stderr}${example.stdout}`.slice(-2_000),
      );

      const compactionSource = await fs.readFile(path.join(PROJECT_ROOT, "examples", "custom-compaction.mjs"), "utf8");
      const compactionImports = [...compactionSource.matchAll(/from\s+"([^"]+)"/g)].map((match) => match[1]!);
      assert(
        compactionImports.length > 0 &&
          compactionImports.every((name) => name.startsWith("node:") || name === "eagent/sdk"),
        "examples/custom-compaction.mjs imports only eagent/sdk and Node built-ins",
        compactionImports.join(", "),
      );
      await fs.writeFile(path.join(sdkProject, "custom-compaction.mjs"), compactionSource);
      modelFixture.requests.length = 0;
      modelFixture.script([
        { kind: "text", text: "First answer." },
        { kind: "text", text: "Second answer." },
      ]);
      const compaction = await runAsync(
        process.execPath,
        [path.join(sdkProject, "custom-compaction.mjs"), "First prompt", "Second prompt"],
        { cwd: exampleProject, env: isolatedCliEnv(exampleHome), timeoutMs: 60_000 },
      );
      assert(
        compaction.status === 0 &&
          compaction.stdout.includes("[recent-prompts, manual]") &&
          compaction.stdout.includes("Earlier prompts:\n- First prompt\nFocus requested: keep file names") &&
          compaction.stdout.includes("[messages after compaction: 4]") &&
          modelFixture.requests.length === 2,
        "examples/custom-compaction.mjs compacts with its strategy against the installed package, without a summary request",
        `${compaction.stderr}${compaction.stdout}`.slice(-2_000),
      );
      const stepSource = await fs.readFile(path.join(PROJECT_ROOT, "examples", "permission-step.mjs"), "utf8");
      const stepSpecifiers = [...stepSource.matchAll(/from\s+"([^"]+)"/g)].map((match) => match[1]!);
      assert(
        stepSpecifiers.length > 0 && stepSpecifiers.every((name) => name.startsWith("node:") || name === "eagent/sdk"),
        "examples/permission-step.mjs imports only eagent/sdk and Node built-ins",
        stepSpecifiers.join(", "),
      );
      await fs.writeFile(path.join(sdkProject, "permission-step.mjs"), stepSource);
      modelFixture.script([
        { kind: "tool", name: "Write", input: { file_path: "src/app.js", content: "fixed" } },
        { kind: "text", text: "Writing there is not allowed." },
      ]);
      const stepExample = await runAsync(process.execPath, [path.join(sdkProject, "permission-step.mjs"), "Fix it."], {
        cwd: exampleProject,
        env: isolatedCliEnv(exampleHome),
        timeoutMs: 60_000,
      });
      assert(
        stepExample.status === 0 &&
          stepExample.stdout.includes("[stopped: completed]") &&
          stepExample.stderr.includes("[Write] Permission denied for Write: only files under docs/ may change") &&
          !(await fs
            .access(path.join(exampleProject, "src", "app.js"))
            .then(() => true)
            .catch(() => false)),
        "examples/permission-step.mjs runs against the installed package and its step denies a write outside docs/",
        `${stepExample.stderr}${stepExample.stdout}`.slice(-2_000),
      );

      const hookSource = await fs.readFile(path.join(PROJECT_ROOT, "examples", "lifecycle-hook.mjs"), "utf8");
      const hookSpecifiers = [...hookSource.matchAll(/from\s+"([^"]+)"/g)].map((match) => match[1]!);
      assert(
        hookSpecifiers.length > 0 && hookSpecifiers.every((name) => name.startsWith("node:") || name === "eagent/sdk"),
        "examples/lifecycle-hook.mjs imports only eagent/sdk and Node built-ins",
        hookSpecifiers.join(", "),
      );
      await fs.writeFile(path.join(sdkProject, "lifecycle-hook.mjs"), hookSource);
      modelFixture.script([
        { kind: "tool", name: "Read", input: { file_path: "README.md" } },
        { kind: "text", text: "A short README." },
      ]);
      const hookExample = await runAsync(
        process.execPath,
        [path.join(sdkProject, "lifecycle-hook.mjs"), "Summarize."],
        {
          cwd: exampleProject,
          env: isolatedCliEnv(exampleHome),
          timeoutMs: 60_000,
        },
      );
      assert(
        hookExample.status === 0 &&
          hookExample.stdout.includes("A short README.") &&
          /\[hook\] Read: allow \(read-only\)/.test(hookExample.stderr) &&
          /\[hook\] main request completed after 1 attempt\(s\)/.test(hookExample.stderr) &&
          /\[hook\] session \S+ ended/.test(hookExample.stderr),
        "examples/lifecycle-hook.mjs runs against the installed package and its hooks see the requests, the decision, and the end",
        `${hookExample.stderr}${hookExample.stdout}`.slice(-2_000),
      );

      const harnessSource = await fs.readFile(path.join(PROJECT_ROOT, "examples", "define-harness.mjs"), "utf8");
      const harnessSpecifiers = [...harnessSource.matchAll(/from\s+"([^"]+)"/g)].map((match) => match[1]!);
      assert(
        harnessSpecifiers.length > 0 &&
          harnessSpecifiers.every((name) => name.startsWith("node:") || name === "eagent/sdk"),
        "examples/define-harness.mjs imports only eagent/sdk and Node built-ins",
        harnessSpecifiers.join(", "),
      );
      await fs.writeFile(path.join(sdkProject, "define-harness.mjs"), harnessSource);
      modelFixture.requests.length = 0;
      modelFixture.script([
        { kind: "tool", name: "Bash", input: { command: "git push origin main" } },
        { kind: "tool", name: "CountLines", input: { path: "README.md" } },
        { kind: "text", text: "README.md has 3 lines." },
      ]);
      const harnessExample = await runAsync(
        process.execPath,
        [path.join(sdkProject, "define-harness.mjs"), "Count the lines."],
        { cwd: exampleProject, env: isolatedCliEnv(exampleHome), timeoutMs: 60_000 },
      );
      const harnessTools = ((modelFixture.requests[0]?.body.tools as Array<{ name: string }> | undefined) ?? []).map(
        (tool) => tool.name,
      );
      assert(
        harnessExample.status === 0 &&
          harnessExample.stdout.includes("README.md has 3 lines.") &&
          harnessExample.stderr.includes("[component] tool:CountLines from sdk reviewer") &&
          harnessExample.stderr.includes("[component] permission_step:no-push from sdk reviewer") &&
          harnessExample.stderr.includes("[decision] CountLines: allow") &&
          harnessExample.stderr.includes("[CountLines] README.md: 3 lines") &&
          harnessTools.includes("CountLines") &&
          !harnessTools.includes("WebSearch") &&
          JSON.stringify(modelFixture.requests[0]?.body.system).includes("Report findings as a short list."),
        "examples/define-harness.mjs runs against the installed package with its settings and components",
        `${harnessExample.stderr}${harnessExample.stdout}`.slice(-2_000),
      );
      assert(
        harnessExample.stderr.includes("[decision] Bash: deny") &&
          harnessExample.stderr.includes("[Bash] Permission denied for Bash: this agent never pushes"),
        "examples/define-harness.mjs: its no-push step denies a git push and its hook sees the denial",
        harnessExample.stderr.slice(-2_000),
      );

      // The plugin example: copy it, load it with the installed SDK, and call its tool.
      const pluginExample = path.join(tempRoot, "word-tools");
      await fs.cp(path.join(PROJECT_ROOT, "examples", "plugin-extensions"), pluginExample, { recursive: true });
      const pluginEntry = await fs.readFile(path.join(pluginExample, "extensions.mjs"), "utf8");
      assert(
        [...pluginEntry.matchAll(/from\s+"([^"]+)"/g)].every((match) => match[1]!.startsWith("node:")),
        "examples/plugin-extensions imports nothing but Node built-ins",
      );
      modelFixture.requests.length = 0;
      modelFixture.script([
        { kind: "tool", name: "word-tools__CountWords", input: { path: "README.md" } },
        { kind: "text", text: "README.md has 5 words." },
      ]);
      const pluginRun = await runAsync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          [
            "const { createAgentRuntime } = await import('eagent/sdk');",
            `const runtime = await createAgentRuntime({ cwd: ${JSON.stringify(exampleProject)}, trust: 'session', pluginDirs: [${JSON.stringify(pluginExample)}] });`,
            "const inventory = await runtime.getInventory();",
            "for (const item of inventory.codeComponents) console.error('[component]', item.id, item.pluginId, item.hash);",
            "const session = await runtime.createSession({ persist: false });",
            "session.subscribe((event) => { if (event.type === 'tool_completed') console.error('[tool]', event.result.content); });",
            "const result = await session.send('Count the words.');",
            "await session.close();",
            "await runtime.dispose();",
            "console.log(result.reason);",
          ].join(" "),
        ],
        { cwd: sdkProject, env: isolatedCliEnv(exampleHome), timeoutMs: 60_000 },
      );
      assert(
        pluginRun.status === 0 &&
          pluginRun.stdout.trim() === "completed" &&
          /\[component\] tool:word-tools__CountWords word-tools@dev [0-9a-f]{16}/.test(pluginRun.stderr) &&
          pluginRun.stderr.includes("[component] prompt_section:word-tools:word_counts") &&
          pluginRun.stderr.includes("[component] lifecycle_hook:word-tools:decisions") &&
          pluginRun.stderr.includes("[word-tools] word-tools__CountWords: allow") &&
          pluginRun.stderr.includes("[tool] README.md: 5 words"),
        "examples/plugin-extensions loads in the installed package and the model calls its tool",
        `${pluginRun.stderr}${pluginRun.stdout}`.slice(-2_000),
      );

      // Use the installed SDK with independent, data-only specs. Preview must not create a session.
      const recipes = path.join(examplesCheck, "task-harness");
      const routeExample = path.join(recipes, "run.mjs");
      for (const name of ["direct", "evidence", "maintenance"]) {
        await fs.copyFile(path.join(examplesRoot, "task-harness", name + ".json"), path.join(recipes, name + ".json"));
      }
      const routeOptions = { cwd: exampleProject, env: isolatedCliEnv(exampleHome), timeoutMs: 60_000 };
      modelFixture.requests.length = 0;
      for (const [name, ...args] of [
        ["direct", "Rename a folder"],
        ["maintenance", "重构函数"],
        ["evidence", "核对原始资料"],
        ["evidence", "核对仓库中的商品代码，回复不要用代码块"],
        ["evidence", "Compare invoices using the provided export.js command."],
        ["direct", "把三份文件移动到仓库目录。"],
        ["maintenance", "Fix the failing tests in this project."],
        ["maintenance", "优化这个函数的边界处理。"],
        ["default", "Hello"],
        ["direct", "--profile", "direct", "Review the implementation"],
      ] as const) {
        const pick = await runAsync(process.execPath, [routeExample, ...args], routeOptions);
        assert(
          pick.status === 0 && pick.stdout.trim() === name && !modelFixture.requests.length,
          "task-harness previews " + name + " without asking the model",
          pick.stderr,
        );
      }
      const aliasDir = path.join(sdkProject, "recipe-link");
      await fs.symlink(recipes, aliasDir, "junction");
      const linked = await runAsync(
        process.execPath,
        [path.join(aliasDir, "run.mjs"), "Compare the reports."],
        routeOptions,
      );
      assert(
        linked.status === 0 && linked.stdout.trim() === "evidence" && !modelFixture.requests.length,
        "task-harness preview also runs through a linked directory",
        linked.stderr,
      );
      const invalidChoice = await runAsync(
        process.execPath,
        [routeExample, "--profile", "../other", "Hi"],
        routeOptions,
      );
      assert(invalidChoice.status !== 0 && !modelFixture.requests.length, "task-harness rejects unlisted recipes");
      modelFixture.script([{ kind: "text", text: "The sources agree." }]);
      const routed = await runAsync(process.execPath, [routeExample, "--run", "Compare the reports."], routeOptions);
      assert(
        routed.status === 0 &&
          routed.stdout.includes("The sources agree.") &&
          routed.stderr.includes("[profile] evidence ") &&
          modelFixture.requests.length === 1 &&
          JSON.stringify(modelFixture.requests[0]?.body.system).includes("Preserve source identifiers"),
        "task-harness runs the selected recipe on the first request through the installed SDK",
        routed.stderr,
      );

      // A non-interactive host cannot answer a pending question. Exercise the same
      // recipe, discovering the question tool first if this provider defers it.
      const routeTools = (modelFixture.requests[0]?.body.tools as Array<{ name: string }> | undefined) ?? [];
      const findQuestion = !routeTools.some((tool) => tool.name === "AskUserQuestion");
      modelFixture.requests.length = 0;
      modelFixture.script([
        ...(findQuestion
          ? [{ kind: "tool" as const, name: "ToolSearch", input: { query: "select:AskUserQuestion" } }]
          : []),
        {
          kind: "tool",
          name: "AskUserQuestion",
          input: { questions: [{ question: "Format?", header: "Format", options: [{ label: "A" }, { label: "B" }] }] },
        },
        { kind: "tool", name: "Write", input: { file_path: "route-denied.txt", content: "x" } },
        { kind: "text", text: "Nothing was written." },
      ]);
      const unattended = await runAsync(
        process.execPath,
        [routeExample, "--run", "Compare the reports."],
        routeOptions,
      );
      const finalMessages = JSON.stringify(modelFixture.requests.at(-1)?.body.messages ?? []);
      assert(
        unattended.status === 0 &&
          unattended.stdout.includes("Nothing was written.") &&
          unattended.stderr.includes("[confirmation declined] Write") &&
          finalMessages.includes("declined to answer") &&
          finalMessages.includes("Permission denied for Write") &&
          modelFixture.requests.length === (findQuestion ? 4 : 3) &&
          !(await fs
            .access(path.join(exampleProject, "route-denied.txt"))
            .then(() => true)
            .catch(() => false)),
        "task-harness cancels unanswered questions and denies unapproved writes without waiting for a frontend",
        `${unattended.stderr}${unattended.stdout}${finalMessages}`.slice(-2_000),
      );

      // The smallest Agent: minimal and one prompt section; confirmations approved only with --yes.
      await fs.writeFile(
        path.join(sdkProject, "minimal-agent.mjs"),
        await fs.readFile(path.join(PROJECT_ROOT, "examples", "minimal-agent.mjs"), "utf8"),
      );
      modelFixture.requests.length = 0;
      modelFixture.script([
        { kind: "tool", name: "Read", input: { file_path: "README.md" } },
        { kind: "tool", name: "Write", input: { file_path: "notes.txt", content: "from the minimal agent\n" } },
        { kind: "text", text: "Wrote notes.txt." },
      ]);
      const minimalRun = await runAsync(
        process.execPath,
        [path.join(sdkProject, "minimal-agent.mjs"), "--yes", "Write notes."],
        { cwd: exampleProject, env: isolatedCliEnv(exampleHome), timeoutMs: 60_000 },
      );
      const minimalTools = ((modelFixture.requests[0]?.body.tools as Array<{ name: string }> | undefined) ?? [])
        .map((tool) => tool.name)
        .sort();
      const minimalSystem = JSON.stringify(modelFixture.requests[0]?.system ?? "");
      const minimalNotes = await fs.readFile(path.join(exampleProject, "notes.txt"), "utf8").catch(() => null);
      assert(
        minimalRun.status === 0 &&
          minimalRun.stdout.includes("Wrote notes.txt.") &&
          minimalRun.stdout.includes("[stopped: completed]") &&
          minimalRun.stderr.includes("[Read] ") &&
          !minimalRun.stderr.includes("[permission] Read") &&
          /\[permission\] Write .*: approved/.test(minimalRun.stderr) &&
          minimalRun.stderr.includes("[Write] Created file") &&
          minimalNotes === "from the minimal agent\n" &&
          modelFixture.requests.length === 3,
        "examples/minimal-agent.mjs runs against the installed package: a read runs, a write asks and --yes approves it",
        `${minimalRun.stderr}${minimalRun.stdout}`.slice(-2_000),
      );
      assert(
        JSON.stringify(minimalTools) === JSON.stringify(["Bash", "Edit", "Read", "Write"]) &&
          minimalSystem.includes(MINIMAL_IDENTITY) &&
          minimalSystem.includes("Keep each change small."),
        "examples/minimal-agent.mjs sends minimal's four tools, its identity, and the example's prompt section",
        `${minimalTools.join(", ")} ${minimalSystem.slice(0, 1_000)}`,
      );
      modelFixture.script([
        { kind: "tool", name: "Write", input: { file_path: "denied.txt", content: "x" } },
        { kind: "text", text: "Could not write." },
      ]);
      const minimalDenied = await runAsync(process.execPath, [path.join(sdkProject, "minimal-agent.mjs"), "Write."], {
        cwd: exampleProject,
        env: isolatedCliEnv(exampleHome),
        timeoutMs: 60_000,
      });
      assert(
        minimalDenied.status === 0 &&
          minimalDenied.stdout.includes("[stopped: completed]") &&
          /\[permission\] Write .*: denied/.test(minimalDenied.stderr) &&
          !(await fs
            .access(path.join(exampleProject, "denied.txt"))
            .then(() => true)
            .catch(() => false)),
        "examples/minimal-agent.mjs without --yes denies the confirmation and nothing is written",
        `${minimalDenied.stderr}${minimalDenied.stdout}`.slice(-2_000),
      );

      // A non-coding Agent: three tools of its own, a policy step, a per-turn source, and two hooks.
      const deskDir = path.join(sdkProject, "support-desk");
      await fs.cp(path.join(PROJECT_ROOT, "examples", "support-desk"), deskDir, {
        recursive: true,
        filter: (source) => path.basename(source) !== "tickets",
      });
      modelFixture.requests.length = 0;
      modelFixture.script([
        { kind: "tool", name: "SearchFaq", input: { query: "returns refund" } },
        { kind: "tool", name: "LookupOrder", input: { order: "A-1002" } },
        { kind: "tool", name: "OpenTicket", input: { order: "A-1002", priority: "high", summary: "Chair damaged" } },
        { kind: "tool", name: "OpenTicket", input: { order: "A-1002", priority: "urgent", summary: "Upset" } },
        { kind: "text", text: "I opened ticket A-1002-1 for you." },
      ]);
      const deskRun = await runAsync(process.execPath, [path.join(deskDir, "agent.mjs"), "My chair arrived damaged."], {
        cwd: sdkProject,
        env: isolatedCliEnv(exampleHome),
        timeoutMs: 60_000,
      });
      const deskTools = ((modelFixture.requests[0]?.body.tools as Array<{ name: string }> | undefined) ?? [])
        .map((tool) => tool.name)
        .sort();
      const deskSystem = JSON.stringify(modelFixture.requests[0]?.system ?? "");
      const deskMessages = JSON.stringify(modelFixture.requests.at(-1)?.messages ?? []);
      const ticketsDir = path.join(deskDir, "data", "tickets");
      const tickets = await fs.readdir(ticketsDir).catch(() => [] as string[]);
      const ticket =
        tickets.length === 1
          ? (JSON.parse(await fs.readFile(path.join(ticketsDir, tickets[0]!), "utf8")) as Record<string, unknown>)
          : null;
      assert(
        deskRun.status === 0 &&
          deskRun.stdout.includes("I opened ticket A-1002-1 for you.") &&
          deskRun.stdout.includes("[stopped: completed]") &&
          deskRun.stderr.includes("[audit] SearchFaq: allow (read-only)") &&
          deskRun.stderr.includes("[audit] LookupOrder: allow (read-only)") &&
          deskRun.stderr.includes("[audit] OpenTicket: allow (ticket-policy)") &&
          deskRun.stderr.includes("[audit] OpenTicket: deny (ticket-policy)") &&
          deskRun.stderr.includes("[OpenTicket] Opened ticket A-1002-1 (high).") &&
          deskRun.stderr.includes(
            "[OpenTicket] Permission denied for OpenTicket: urgent cases go to a person by phone",
          ) &&
          !deskRun.stderr.includes("[permission]") &&
          /\[usage\] 5 model request\(s\), \d+ in \/ \d+ out tokens/.test(deskRun.stderr) &&
          modelFixture.requests.length === 5,
        "examples/support-desk runs against the installed package: its tools are called, its step allows one ticket and denies the urgent one, its hooks see every decision and request",
        `${deskRun.stderr}${deskRun.stdout}`.slice(-2_000),
      );
      assert(
        JSON.stringify(tickets) === JSON.stringify(["A-1002-1.json"]) &&
          ticket?.order === "A-1002" &&
          ticket?.priority === "high" &&
          deskMessages.includes("Unused items can be returned within 30 days") &&
          deskMessages.includes('\\"item\\":\\"Office chair\\"'),
        "examples/support-desk writes the allowed ticket only, and the FAQ and order results reach the model",
        `${tickets.join(", ")} ${deskMessages.slice(-1_000)}`,
      );
      assert(
        JSON.stringify(deskTools) === JSON.stringify(["LookupOrder", "OpenTicket", "SearchFaq"]) &&
          deskSystem.includes("You are the support desk assistant of a small online shop.") &&
          !deskSystem.includes(MINIMAL_IDENTITY) &&
          deskSystem.includes("say what you could not check instead of guessing") &&
          !/coding tasks|editing code|Edit for precise changes/.test(deskSystem) &&
          deskSystem.includes("Answer from the FAQ and the order list only") &&
          deskSystem.includes("Open tickets:\\nNone."),
        "examples/support-desk offers only its own three tools (no file or shell tool), its identity and instructions (no coding instructions), policy, and open tickets",
        `${deskTools.join(", ")} ${deskSystem.slice(0, 1_000)}`,
      );

      // A Harness package from `eagent harness init`: its own tests pass against
      // the installed package, and `--harness <dir>` runs it.
      const scaffoldDir = path.join(sdkProject, "word-counter");
      const scaffold = await runAsync(
        process.execPath,
        [path.join(installedPackage, "dist", "eagent.js"), "harness", "init", scaffoldDir],
        { cwd: sdkProject, env: isolatedCliEnv(exampleHome), timeoutMs: 60_000 },
      );
      await fs.mkdir(path.join(scaffoldDir, "node_modules"), { recursive: true });
      await fs.symlink(installedPackage, path.join(scaffoldDir, "node_modules", "eagent"), "junction");
      const scaffoldTest = await runAsync(process.execPath, ["--test"], {
        cwd: scaffoldDir,
        env: isolatedCliEnv(path.join(tempRoot, "scaffold-home")),
        timeoutMs: 120_000,
      });
      modelFixture.requests.length = 0;
      modelFixture.script([
        { kind: "tool", name: "CountWords", input: { text: "to be or not to be" } },
        { kind: "text", text: "Six words." },
      ]);
      const scaffoldRun = await runAsync(
        process.execPath,
        [path.join(installedPackage, "dist", "eagent.js"), "--harness", scaffoldDir, "-p", "Count the words."],
        { cwd: exampleProject, env: isolatedCliEnv(exampleHome), timeoutMs: 60_000 },
      );
      const scaffoldTools = ((modelFixture.requests[0]?.body.tools as Array<{ name: string }> | undefined) ?? []).map(
        (tool) => tool.name,
      );
      assert(
        scaffold.status === 0 &&
          scaffoldTest.status === 0 &&
          scaffoldRun.status === 0 &&
          scaffoldRun.stdout.includes("Six words.") &&
          JSON.stringify(scaffoldTools) === JSON.stringify(["CountWords"]) &&
          JSON.stringify(modelFixture.requests[1]?.messages).includes("6 words"),
        "eagent harness init creates a package whose tests pass against the installed package and that --harness <dir> runs",
        `${scaffold.stderr}${scaffoldTest.stdout}${scaffoldTest.stderr}${scaffoldRun.stderr}${scaffoldRun.stdout}`.slice(
          -2_000,
        ),
      );

      // The Harness package example: its own tests pass against the installed
      // package, and `--harness <dir>` runs it the way the scaffold runs.
      const expenseDir = path.join(sdkProject, "expense-desk");
      await fs.cp(path.join(PROJECT_ROOT, "examples", "harness-package"), expenseDir, { recursive: true });
      await fs.mkdir(path.join(expenseDir, "node_modules"), { recursive: true });
      await fs.symlink(installedPackage, path.join(expenseDir, "node_modules", "eagent"), "junction");
      const expenseTest = await runAsync(process.execPath, ["--test", "--test-reporter=tap"], {
        cwd: expenseDir,
        env: isolatedCliEnv(path.join(tempRoot, "expense-test-home")),
        timeoutMs: 120_000,
      });
      assert(
        expenseTest.status === 0 && /^# pass 3$/m.test(expenseTest.stdout) && /^# fail 0$/m.test(expenseTest.stdout),
        "examples/harness-package: its own tests pass against the installed package",
        `${expenseTest.stdout}${expenseTest.stderr}`.slice(-2_000),
      );
      const expenseWorkspace = path.join(tempRoot, "expense-workspace");
      await fs.mkdir(expenseWorkspace, { recursive: true });
      const expenseScript = () =>
        modelFixture.script([
          { kind: "tool", name: "CheckExpense", input: { category: "taxi", amount: 42, receipt: true } },
          {
            kind: "tool",
            name: "FileClaim",
            input: {
              category: "taxi",
              amount: 42,
              receipt: true,
              date: "2026-12-01",
              description: "Taxi to the airport",
            },
          },
          {
            kind: "tool",
            name: "FileClaim",
            input: { category: "meal", amount: 75, receipt: true, date: "2026-12-01", description: "Team dinner" },
          },
          { kind: "text", text: "Filed C-001; the dinner is over the meal limit." },
        ]);
      const toolResults = () =>
        ((modelFixture.requests.at(-1)?.messages ?? []) as Array<{ content?: unknown }>).flatMap((message) =>
          Array.isArray(message.content)
            ? (message.content as Array<{ type: string; content?: unknown }>)
                .filter((block) => block.type === "tool_result")
                .map((block) => (typeof block.content === "string" ? block.content : JSON.stringify(block.content)))
            : [],
        );
      const claimFiles = () => fs.readdir(path.join(expenseWorkspace, "claims")).catch(() => [] as string[]);
      modelFixture.requests.length = 0;
      expenseScript();
      const expenseRun = await runAsync(
        process.execPath,
        [
          path.join(installedPackage, "dist", "eagent.js"),
          "--harness",
          expenseDir,
          "--trust-project-config",
          "-p",
          "File my taxi and my team dinner.",
        ],
        { cwd: expenseWorkspace, env: isolatedCliEnv(exampleHome), timeoutMs: 60_000 },
      );
      const expenseTools = ((modelFixture.requests[0]?.body.tools as Array<{ name: string }> | undefined) ?? [])
        .map((tool) => tool.name)
        .sort();
      const expenseSystem = JSON.stringify(modelFixture.requests[0]?.system ?? "");
      const expenseResults = toolResults();
      const expenseClaims = await claimFiles();
      const claim =
        expenseClaims.length === 1
          ? (JSON.parse(await fs.readFile(path.join(expenseWorkspace, "claims", expenseClaims[0]!), "utf8")) as Record<
              string,
              unknown
            >)
          : null;
      assert(
        expenseRun.status === 0 &&
          expenseRun.stdout.includes("Filed C-001; the dinner is over the meal limit.") &&
          JSON.stringify(expenseTools) === JSON.stringify(["CheckExpense", "FileClaim"]) &&
          modelFixture.requests.length === 4,
        "examples/harness-package runs with --harness <dir> and offers only its two tools",
        `${expenseTools.join(", ")} ${expenseRun.stderr}${expenseRun.stdout}`.slice(-2_000),
      );
      assert(
        JSON.stringify(expenseResults) ===
          JSON.stringify([
            "Within policy: taxi 42 EUR.",
            "Filed claim C-001: taxi 42 EUR.",
            "Permission denied for FileClaim: meal is limited to 60 EUR",
          ]) &&
          JSON.stringify(expenseClaims) === JSON.stringify(["C-001.json"]) &&
          claim?.category === "taxi" &&
          claim?.amount === 42,
        "examples/harness-package: CheckExpense answers from the shipped policy, its step allows the taxi claim and denies the dinner over the limit, and only the allowed claim is written",
        `${expenseResults.join(" | ")} ${expenseClaims.join(", ")}`,
      );
      assert(
        expenseSystem.includes("You are the expense desk of a small company.") &&
          expenseSystem.includes("| taxi | 80 | 30 |") &&
          expenseSystem.includes("Claims filed in this workspace:\\nNone yet.") &&
          !expenseSystem.includes(MINIMAL_IDENTITY),
        "examples/harness-package sends its identity, the policy file it ships, and the claims filed so far",
        expenseSystem.slice(0, 1_500),
      );
      // In a workspace that is not trusted, the step's allow for a write becomes
      // a confirmation, which -p denies: nothing is filed.
      await fs.rm(path.join(expenseWorkspace, "claims"), { recursive: true, force: true });
      modelFixture.requests.length = 0;
      expenseScript();
      const expenseUntrusted = await runAsync(
        process.execPath,
        [path.join(installedPackage, "dist", "eagent.js"), "--harness", expenseDir, "-p", "File my expenses."],
        { cwd: expenseWorkspace, env: isolatedCliEnv(exampleHome), timeoutMs: 60_000 },
      );
      const untrustedResults = toolResults();
      assert(
        expenseUntrusted.status === 0 &&
          untrustedResults[0] === "Within policy: taxi 42 EUR." &&
          untrustedResults[1] === "Permission denied for FileClaim." &&
          untrustedResults[2] === "Permission denied for FileClaim: meal is limited to 60 EUR" &&
          (await claimFiles()).length === 0,
        "examples/harness-package in an untrusted workspace: the step cannot approve a write, so -p files nothing",
        `${untrustedResults.join(" | ")} ${expenseUntrusted.stderr}`.slice(-2_000),
      );

      // The RPC example drives the installed CLI over stdio and approves with --yes.
      await fs.writeFile(
        path.join(sdkProject, "rpc-client.mjs"),
        await fs.readFile(path.join(PROJECT_ROOT, "examples", "rpc-client.mjs"), "utf8"),
      );
      modelFixture.requests.length = 0;
      modelFixture.script([
        { kind: "tool", name: "Write", input: { file_path: "rpc-example.txt", content: "from the RPC example\n" } },
        { kind: "text", text: "Example done." },
      ]);
      const rpcExample = await runAsync(
        process.execPath,
        [path.join(sdkProject, "rpc-client.mjs"), "--yes", "Write a file."],
        {
          cwd: exampleProject,
          // `node` from the PATH isolatedCliEnv puts first; the example splits the command on spaces.
          env: isolatedCliEnv(exampleHome, {
            EAGENT_COMMAND: `node ${path.join(installedPackage, "dist", "eagent.js")}`,
          }),
          timeoutMs: 60_000,
        },
      );
      const rpcWritten = await fs.readFile(path.join(exampleProject, "rpc-example.txt"), "utf8").catch(() => null);
      assert(
        rpcExample.status === 0 &&
          rpcExample.stdout.includes("Example done.") &&
          rpcExample.stdout.includes("[stopped: completed]") &&
          rpcExample.stderr.includes("[tool] Write") &&
          rpcWritten === "from the RPC example\n" &&
          modelFixture.requests.length === 2,
        "examples/rpc-client.mjs runs a turn through the installed eagent --rpc and approves the write with --yes",
        `${rpcExample.stderr}${rpcExample.stdout}`.slice(-2_000),
      );
    } finally {
      await modelFixture.close();
    }

    // The prompt API: runtime exports and the example.
    const promptApi = run(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        [
          "const { createAgentRuntime, defineContextSource, definePromptSection, isAgentSdkError } = await import('eagent/sdk');",
          "const section = definePromptSection({ name: 'policy', text: 'Be brief.' });",
          "let invalid = false; try { definePromptSection({ name: 'environment', text: 'x' }); } catch (error) { invalid = isAgentSdkError(error, 'prompt'); }",
          "let unplaced = false; try { await createAgentRuntime({ cwd: process.cwd(), services: false, promptSections: [definePromptSection({ name: 'x', after: 'nowhere', text: 'x' })] }); } catch (error) { unplaced = isAgentSdkError(error, 'prompt'); }",
          "const runtime = await createAgentRuntime({ cwd: process.cwd(), services: false, promptSections: [section], contextSources: [defineContextSource({ name: 'ticket', load: () => 'T-1' })] });",
          "const inventory = await runtime.getInventory();",
          "const item = inventory.promptSections.find((entry) => entry.name === 'policy');",
          "const src = inventory.contextSources.find((entry) => entry.name === 'ticket');",
          "await runtime.dispose();",
          "console.log(Object.isFrozen(section), invalid, unplaced, item.source, src.source);",
        ].join(" "),
      ],
      { cwd: sdkProject, env: isolatedCliEnv(path.join(tempRoot, "sdk-home")) },
    );
    assert(
      promptApi.status === 0 && promptApi.stdout.trim() === "true true true sdk sdk",
      "installed eagent/sdk defines prompt sections and context sources and the runtime registers them",
      promptApi.stderr || promptApi.stdout,
    );

    const promptExampleHome = path.join(tempRoot, "prompt-example-home");
    const promptExampleProject = path.join(tempRoot, "prompt-example-project");
    await fs.mkdir(promptExampleProject, { recursive: true });
    await fs.writeFile(path.join(promptExampleProject, "TODO.md"), "- [ ] Ship the release\n- [x] Write notes\n");
    const promptExampleSource = await fs.readFile(path.join(PROJECT_ROOT, "examples", "prompt-context.mjs"), "utf8");
    const promptSpecifiers = [...promptExampleSource.matchAll(/from\s+"([^"]+)"/g)].map((match) => match[1]!);
    assert(
      promptSpecifiers.length > 0 &&
        promptSpecifiers.every((name) => name.startsWith("node:") || name === "eagent/sdk"),
      "examples/prompt-context.mjs imports only eagent/sdk and Node built-ins",
      promptSpecifiers.join(", "),
    );
    await fs.writeFile(path.join(sdkProject, "prompt-context.mjs"), promptExampleSource);
    const promptFixture = createAnthropicFixture();
    await promptFixture.start(promptExampleHome);
    try {
      promptFixture.script([{ kind: "text", text: "Ship the release first." }]);
      const example = await runAsync(process.execPath, [path.join(sdkProject, "prompt-context.mjs"), "What next?"], {
        cwd: promptExampleProject,
        env: isolatedCliEnv(promptExampleHome),
        timeoutMs: 60_000,
      });
      const system = JSON.stringify(promptFixture.requests[0]?.system ?? "");
      assert(
        example.status === 0 &&
          example.stdout.includes("Ship the release first.") &&
          example.stdout.includes("[stopped: completed]") &&
          system.includes("Name the file you plan to change before you change it.") &&
          system.includes("Open items in TODO.md:\\n- [ ] Ship the release") &&
          !system.includes("Write notes") &&
          example.stderr.includes("[context] Working agreement:") &&
          example.stderr.includes("[context] Open items in TODO.md:"),
        "examples/prompt-context.mjs runs a turn against the installed package with its section and source in the prompt",
        `${example.stderr}${example.stdout}${system}`.slice(-2_000),
      );
    } finally {
      await promptFixture.close();
    }

    section("[6] installed CLI");
    const cliEnv = isolatedCliEnv(cliHome);
    for (const [name, bin] of [
      ["eagent", eagentBin],
      ["easy-agent", longBin],
    ] as const) {
      const version = run(bin, ["--version"], { cwd: cliProject, env: cliEnv });
      assert(
        version.stdout.trim() === `eagent ${packageJson.version}`,
        `installed ${name} reports the release version`,
        version.stderr,
      );
      const help = run(bin, ["--help"], { cwd: cliProject, env: cliEnv });
      assert(
        help.status === 0 && help.stdout.includes("eagent [options]"),
        `installed ${name} prints help`,
        help.stderr,
      );
    }

    // RPC mode answers initialize and exits 0 on shutdown from the installed package.
    const rpcInput = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } },
      { jsonrpc: "2.0", id: 2, method: "shutdown" },
    ]
      .map((message) => JSON.stringify(message))
      .join("\n");
    const rpcRun = spawnSync(eagentBin, ["--rpc"], {
      cwd: cliProject,
      env: cliEnv,
      input: `${rpcInput}\n`,
      encoding: "utf-8",
      timeout: 60_000,
    });
    const rpcMessages = (rpcRun.stdout ?? "")
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line) as { id?: number; result?: { protocolVersion?: number } };
        } catch {
          return {};
        }
      });
    assert(
      rpcRun.status === 0 &&
        rpcMessages.find((message) => message.id === 1)?.result?.protocolVersion === 1 &&
        rpcMessages.some((message) => message.id === 2 && message.result),
      "installed eagent --rpc answers initialize and shuts down",
      `${rpcRun.stderr ?? ""}${rpcRun.stdout ?? ""}`.slice(-2_000),
    );

    // ACP mode answers initialize from the installed package and exits 0 when stdin closes.
    const acpRun = spawnSync(eagentBin, ["--acp"], {
      cwd: cliProject,
      env: cliEnv,
      input: `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } })}\n`,
      encoding: "utf-8",
      timeout: 60_000,
    });
    const acpInit = (acpRun.stdout ?? "")
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line) as {
            id?: number;
            result?: { protocolVersion?: number; agentInfo?: { name?: string } };
          };
        } catch {
          return {};
        }
      })
      .find((message) => message.id === 1);
    assert(
      acpRun.status === 0 && acpInit?.result?.protocolVersion === 1 && acpInit.result.agentInfo?.name === "eagent",
      "installed eagent --acp answers initialize",
      `${acpRun.stderr ?? ""}${acpRun.stdout ?? ""}`.slice(-2_000),
    );

    const provider = await startFixtureProvider();
    try {
      const providerEnv = isolatedCliEnv(cliHome, {
        EASY_AGENT_API_KEY: "release-fixture-token",
        EASY_AGENT_BASE_URL: provider.baseURL,
        EASY_AGENT_PROTOCOL: "anthropic",
        EASY_AGENT_MODEL: FIXTURE_MODEL,
      });

      const invalidHome = path.join(tempRoot, "invalid-config-home");
      const invalidDir = path.join(invalidHome, ".easy-agent");
      await fs.mkdir(invalidDir, { recursive: true });
      const invalidFile = path.join(invalidDir, "settings.json");
      const original = JSON.stringify(
        {
          unknownOption: "private-invalid-value",
          model: "saved",
          models: {
            saved: { protocol: "anthropic", model: FIXTURE_MODEL, baseURL: provider.baseURL, apiKey: "fixture-secret" },
          },
        },
        null,
        3,
      );
      await fs.writeFile(invalidFile, original);
      const blocked = await runAsync(eagentBin, ["-p", "Say hello."], {
        cwd: cliProject,
        env: isolatedCliEnv(invalidHome),
      });
      assert(
        blocked.status !== 0 &&
          /unknown setting/.test(blocked.stderr + blocked.stdout) &&
          !/fixture-secret|private-invalid-value/.test(blocked.stderr + blocked.stdout) &&
          (await fs.readFile(invalidFile, "utf8")) === original &&
          provider.requests() === 0,
        "installed startup rejects unknown configuration before HTTP without rewriting or exposing values",
        blocked.stderr || blocked.stdout,
      );

      const text = await runAsync(eagentBin, ["-p", "Say hello."], { cwd: cliProject, env: providerEnv });
      assert(
        text.status === 0 && text.stdout === `${FIXTURE_REPLY}\n`,
        "installed Headless text mode answers",
        text.stderr || text.stdout,
      );

      const json = await runAsync(eagentBin, ["-p", "Say hello.", "--output-format", "json"], {
        cwd: cliProject,
        env: providerEnv,
      });
      let result: Record<string, unknown> | undefined;
      try {
        result = JSON.parse(json.stdout) as Record<string, unknown>;
      } catch {
        result = undefined;
      }
      assert(
        json.status === 0 &&
          result?.type === "result" &&
          result.schema_version === 1 &&
          result.result === FIXTURE_REPLY &&
          result.is_error === false,
        "installed Headless JSON mode returns a versioned result",
        json.stderr || json.stdout,
      );
      assert(
        provider.requests() === 2,
        "Headless runs reach only the configured provider endpoint",
        `requests=${provider.requests()}`,
      );

      // `eagent trace` reads a saved session's records: text and JSON, read-only.
      // Headless runs keep no transcript, so the installed SDK records one.
      const recorded = await runAsync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          [
            "const { createAgentRuntime } = await import('eagent/sdk');",
            "const { realpath } = await import('node:fs/promises');",
            "const cwd = await realpath(process.argv[1]);",
            "const runtime = await createAgentRuntime({ cwd, trust: 'session', services: false, logger: { warn() {}, error() {} } });",
            "const session = await runtime.createSession();",
            "await session.send('Say hello.');",
            "console.log(session.id);",
            "await runtime.dispose();",
          ].join(" "),
          cliProject,
        ],
        { cwd: sdkProject, env: providerEnv },
      );
      const recordedId = recorded.stdout.trim();
      assert(
        recorded.status === 0 && /^[0-9a-f-]{36}$/.test(recordedId),
        "the installed SDK saves a session with request records",
        recorded.stderr || recorded.stdout,
      );
      const requestsBeforeTrace = provider.requests();
      const fileState = async () =>
        (
          await Promise.all(
            [...(await collectFiles(cliHome)), ...(await collectFiles(cliProject))].map(async (file) => {
              const info = await fs.stat(file);
              return `${file} ${info.size} ${info.mtimeMs}`;
            }),
          )
        ).sort();
      const filesBefore = await fileState();
      const traceRun = (args: string[]) =>
        runAsync(eagentBin, ["trace", ...args], { cwd: cliProject, env: providerEnv });
      const sessionsRun = await traceRun(["sessions", "--json"]);
      let sessions: Array<{ sessionId: string }> = [];
      try {
        sessions = JSON.parse(sessionsRun.stdout) as Array<{ sessionId: string }>;
      } catch {
        sessions = [];
      }
      assert(
        sessionsRun.status === 0 && sessions.length === 1 && sessions[0]?.sessionId === recordedId,
        "installed eagent trace sessions lists the saved sessions as JSON",
        sessionsRun.stderr || sessionsRun.stdout,
      );
      const traceJsonRun = await traceRun(["--json", "--all"]);
      let tracePage:
        | {
            sessionId?: string;
            source?: string;
            hasMore?: boolean;
            skippedLines?: number;
            entries?: Array<{
              kind: string;
              cursor?: string;
              contentStatus?: string;
              request?: {
                purpose?: string;
                estimated?: boolean;
                model?: { sent?: string };
                result?: { usage?: { input_tokens?: number } };
              };
            }>;
          }
        | undefined;
      try {
        tracePage = JSON.parse(traceJsonRun.stdout) as typeof tracePage;
      } catch {
        tracePage = undefined;
      }
      const traceRequest = tracePage?.entries?.find((entry) => entry.kind === "request");
      assert(
        traceJsonRun.status === 0 &&
          tracePage?.sessionId === sessions[0]?.sessionId &&
          tracePage?.source === "file" &&
          tracePage.hasMore === false &&
          tracePage.skippedLines === 0 &&
          typeof traceRequest?.cursor === "string" &&
          traceRequest.contentStatus === "none" &&
          traceRequest.request?.purpose === "main" &&
          traceRequest.request.estimated === true &&
          traceRequest.request.model?.sent === FIXTURE_MODEL &&
          typeof traceRequest.request.result?.usage?.input_tokens === "number",
        "installed eagent trace --json returns the latest session's records as a TracePage",
        traceJsonRun.stderr || traceJsonRun.stdout.slice(0, 2_000),
      );
      const traceTextRun = await traceRun([String(sessions[0]?.sessionId).slice(0, 8)]);
      assert(
        traceTextRun.status === 0 &&
          traceTextRun.stdout.startsWith(`Session ${sessions[0]?.sessionId}\n`) &&
          new RegExp(`request main {2}${FIXTURE_MODEL} {2}in \\d+ / out \\d+ tok`).test(traceTextRun.stdout) &&
          /prompt ~[\d,]+ tok \(estimate\); no body \(recorded at summary\)/.test(traceTextRun.stdout),
        "installed eagent trace prints the timeline with estimates, provider usage, and the missing body marked",
        traceTextRun.stderr || traceTextRun.stdout,
      );
      const traceMissing = await traceRun(["00000000-0000-4000-8000-000000000000", "--json"]);
      let traceError: { error?: { code?: string } } = {};
      try {
        traceError = JSON.parse(traceMissing.stdout) as typeof traceError;
      } catch {
        traceError = {};
      }
      const traceUsage = await traceRun(["--bogus"]);
      assert(
        traceMissing.status === 1 &&
          traceError.error?.code === "not_found" &&
          traceUsage.status === 2 &&
          /\(usage\)/.test(traceUsage.stderr),
        "installed eagent trace reports not_found and usage errors with their exit codes",
        `${traceMissing.stdout}${traceUsage.stderr}`,
      );
      assert(
        provider.requests() === requestsBeforeTrace &&
          JSON.stringify(await fileState()) === JSON.stringify(filesBefore),
        "installed eagent trace sends no request and changes no file",
        `requests=${provider.requests()}`,
      );

      if (process.platform === "win32") {
        process.stdout.write("    interactive startup skipped: no pseudo-terminal helper on Windows\n");
      } else {
        const interactive = await runInteractiveStartup(eagentBin, cliProject, providerEnv);
        assert(interactive.trustPrompt, "interactive startup asks for workspace trust", interactive.screen);
        assert(interactive.banner, "interactive startup renders the REPL after trust", interactive.screen);
        assert(
          interactive.exitCode === 0,
          "interactive session exits cleanly on Ctrl+D",
          `exit=${String(interactive.exitCode)}`,
        );
      }
    } finally {
      await provider.close();
    }

    const cliData = (await collectFiles(cliHome).catch(() => [])).map((file) => path.relative(cliHome, file));
    assert(
      !cliData.some((file) => /stream-debug\.log/.test(file)),
      "installed CLI writes no debug log unless enabled",
      cliData.join(", "),
    );
  }

  section("[7] installer contract");
  const fakeBin = path.join(tempRoot, "fake-bin");
  const npmLog = path.join(tempRoot, "npm.log");
  const fakePrefix = path.join(tempRoot, "npm-prefix");
  await fs.mkdir(fakeBin, { recursive: true });
  const fakeNode = path.join(fakeBin, "node");
  const fakeNpm = path.join(fakeBin, "npm");
  const fakeEagent = path.join(fakeBin, "eagent");
  await Promise.all([
    fs.writeFile(fakeNode, '#!/bin/sh\nprintf "22.22.0\\n"\n', { mode: 0o755 }),
    fs.writeFile(
      fakeNpm,
      `#!/bin/sh\nif [ "$1" = "prefix" ]; then printf '%s\\n' ${JSON.stringify(fakePrefix)}; exit 0; fi\nprintf '%s\\n' "$*" >> ${JSON.stringify(npmLog)}\n`,
      { mode: 0o755 },
    ),
    fs.writeFile(fakeEagent, `#!/bin/sh\nprintf 'eagent ${packageJson.version}\\n'\n`, { mode: 0o755 }),
  ]);

  const installerEnv = {
    ...process.env,
    PATH: `${fakeBin}:/usr/bin:/bin`,
    EAGENT_VERSION: "next",
  };
  const installerFirst = run("/bin/sh", [INSTALLER_FILE], { env: installerEnv });
  const installerSecond = run("/bin/sh", [INSTALLER_FILE], { env: installerEnv });
  assert(installerFirst.status === 0, "installer succeeds with Node 22", installerFirst.stderr);
  assert(installerSecond.status === 0, "installer is idempotent", installerSecond.stderr);
  const npmCalls = (await fs.readFile(npmLog, "utf-8")).trim().split("\n");
  assert(npmCalls.length === 2, "idempotent install invokes npm once per run");
  assert(
    npmCalls.every((call) => call === "install -g --ignore-scripts eagent@next"),
    "installer honors EAGENT_VERSION and disables lifecycle scripts",
    npmCalls.join(" | "),
  );

  await fs.writeFile(fakeNode, '#!/bin/sh\nprintf "20.19.0\\n"\n', { mode: 0o755 });
  const oldInstaller = run("/bin/sh", [INSTALLER_FILE], { env: installerEnv });
  assert(oldInstaller.status === 1, "installer rejects Node 20");
  assert(oldInstaller.stderr.includes("Node.js 22 or newer"), "installer explains the Node requirement");

  await fs.writeFile(fakeNode, '#!/bin/sh\nprintf "22.22.0\\n"\n', { mode: 0o755 });
  await fs.rm(fakeEagent);
  const missingPath = run("/bin/sh", [INSTALLER_FILE], { env: installerEnv });
  assert(missingPath.status === 1, "installer fails when the command is not on PATH");
  assert(
    missingPath.stderr.includes(`${fakePrefix}/bin`),
    "installer reports the npm global bin directory",
    missingPath.stderr,
  );

  section("[8] old-Node failure path");
  const simulatedOldNode = run(process.execPath, [
    "--input-type=module",
    "--eval",
    `Object.defineProperty(process.versions, "node", { value: "18.20.0" }); await import(${JSON.stringify(pathToFileURL(DIST_FILE).href)});`,
  ]);
  assert(simulatedOldNode.status === 1, "Node 18 path exits non-zero");
  assert(simulatedOldNode.stderr.includes("requires Node.js 22 or newer"), "Node 18 path prints an actionable message");
} finally {
  await fs.rm(tempRoot, { recursive: true, force: true });
}

process.stdout.write(`\n\u001b[1mRelease verification: ${passed} passed, ${failed} failed.\u001b[0m\n`);
if (failed > 0) process.exitCode = 1;
