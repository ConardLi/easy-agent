/** File and content searches stay useful on large inputs, with or without ripgrep. */
import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";
import { withHarness } from "../harness/active.js";
import { resolveHarnessFromInputs } from "../harness/resolve.js";
import { toolConfigProblems } from "../harness/selection.js";
import type { Tool } from "../tools/Tool.js";
import { fileReadTool } from "../tools/fileReadTool.js";
import { FileReadLedger } from "../tools/fileReads.js";
import { grepTool } from "../tools/grepTool.js";
import { globTool } from "../tools/globTool.js";
import { MAX_IMAGE_BYTES } from "../tools/imageUtils.js";

const root = await realpath(await mkdtemp(join(tmpdir(), "easy-agent-workspace-search-")));
const cwd = join(root, "workspace");
const path = process.env.PATH;
const fileReads = new FileReadLedger();
const spec = (tools: Record<string, unknown> = {}) =>
  resolveHarnessFromInputs({
    layers: [{ source: "user", path: null, raw: { harnesses: { test: { tools } } } }],
    name: "test",
    workspaceTrusted: true,
    env: {},
  });
async function ok(tool: Tool, input: Record<string, unknown>, harness = spec()): Promise<string> {
  const result = await withHarness(harness, () => tool.call(input, { cwd, fileReads }));
  assert.ok(!result.isError, String(result.content).slice(0, 400));
  assert.equal(typeof result.content, "string");
  return result.content as string;
}

try {
  for (const dir of [".git", "src", "src/.git", "vendor", ".hidden"]) await mkdir(join(cwd, dir), { recursive: true });
  await writeFile(join(cwd, ".gitignore"), "vendor/\n*.cache\n*.ignored\n");
  await writeFile(join(cwd, "src/.gitignore"), "generated.ts\n!kept.ignored\n");
  for (const name of [
    "vendor/test.ts",
    "src/generated.ts",
    "file.cache",
    "bad.ignored",
    ".git/head.ts",
    "src/.git/state.ts",
  ]) {
    await writeFile(join(cwd, name), "needle SECRET\n");
  }
  await writeFile(join(cwd, "src/kept.ignored"), "needle keep\n");
  await writeFile(join(cwd, ".env"), "MATCH-HIDDEN-ONLY\n");
  await writeFile(join(cwd, ".hidden/info.md"), "needle hidden\n");
  await writeFile(join(cwd, "src/test.ts"), "before\nNeedle\nnext\nneedle\nafter\n--help\n");
  await writeFile(join(cwd, "src/log.txt"), "MATCH in log\n".repeat(100_000));
  await writeFile(join(cwd, "src/wide.txt"), "MATCH" + "x".repeat(2_000_000) + "\nMATCH tail\n");
  await writeFile(join(root, "outside.txt"), "needle OUTSIDE\n");
  if (process.platform !== "win32") await symlink(join(root, "outside.txt"), join(cwd, "outside.txt"));
  await utimes(join(cwd, "src/test.ts"), new Date(2e12), new Date(2e12));
  for (const fallback of [false, true]) {
    if (fallback) process.env.PATH = join(root, "no-ripgrep");
    const grep = (pattern: string, args = {}) => ok(grepTool, { pattern, ...args });
    const large = await grep("MATCH", { path: "src/log.txt", limit: 2 });
    assert.match(large, /1:MATCH in log\n2:MATCH in log/);
    assert.match(large, /2 of 100000/);
    assert.ok(large.length < 500);
    const wide = await grep("MATCH", { path: "src/wide.txt" });
    assert.match(wide, /MATCH tail/);
    assert.ok(wide.length <= 16_000);
    const visible = await grep("needle");
    assert.doesNotMatch(visible, /SECRET|OUTSIDE/);
    assert.match(visible, /needle hidden/);
    assert.match(visible, /needle keep/);
    const count = await grep("needle", { include: "*.{ts,tsx}", ignore_case: true, output_mode: "count" });
    assert.match(count, /^\.?\/?src\/test\.ts:2$/);
    const byFile = { path: "src/test.ts", output_mode: "count" };
    assert.equal(await grep("e", byFile), "test.ts:6");
    assert.equal(await grep("e", { ...byFile, multiline: true }), "test.ts:11");
    assert.equal(await grep("Needle.*next", { ...byFile, multiline: true }), "test.ts:1");
    const files = await grep("needle", { include: "src/**/*.ts", output_mode: "files_with_matches" });
    assert.match(files, /^\.?\/?src\/test\.ts$/);
    assert.match(await grep("^Needle$", { context: 1 }), /before[\s\S]*Needle[\s\S]*next/);
    assert.match(await grep("Needle.*next", { multiline: true }), /Needle[\s\S]*next/);
    assert.match(await grep("--help"), /test\.ts:6:--help/);
    assert.match(await grep("SECRET", { path: ".git/head.ts" }), /^No matches/);
    assert.match(await ok(globTool, { pattern: "*.ts", path: ".git" }), /^No files/);
    assert.match(
      await ok(
        grepTool,
        { pattern: "SECRET", path: ".git/head.ts" },
        spec({ config: { Grep: { excludeGit: false } } }),
      ),
      /needle SECRET/,
    );
    assert.match(await grep("MATCH-HIDDEN-ONLY", { include: "env" }), /^No matches/);
    assert.match(await ok(globTool, { pattern: "env" }), /^No files/);
    assert.match(await ok(globTool, { pattern: "*.env" }), /\.env/);
    assert.match(await grep("SECRET", { include: "*.ts" }), /^No matches/);
    const all = await ok(grepTool, { pattern: "needle" }, spec({ respectGitignore: false }));
    assert.match(all, /vendor\/test\.ts/);
    assert.doesNotMatch(all, /\.git\//);
    if (fallback) {
      const skipped = await ok(
        grepTool,
        { pattern: "MATCH", path: "src/log.txt" },
        spec({ config: { Grep: { maxFallbackBytes: 4096 } } }),
      );
      assert.match(skipped, /Skipped 1 file.*4096 bytes.*ripgrep/);
    }
    const capped = await ok(
      grepTool,
      { pattern: "MATCH", path: "src/log.txt", limit: 50 },
      spec({ config: { Grep: { maxResults: 1 } } }),
    );
    assert.match(capped, /1 of 100000/);
    const inventory = await ok(globTool, { pattern: "*.ts" });
    assert.match(inventory, /src\/test\.ts/);
    assert.doesNotMatch(inventory, /\.git\/|generated|vendor/);
    const first = await ok(globTool, { pattern: "src/**/*.{ts,txt}" }, spec({ config: { Glob: { maxResults: 1 } } }));
    assert.match(first, /\nsrc\/test\.ts\n/);
    assert.match(first, /1 of 3/);
    assert.doesNotMatch(first, /log\.txt/);
    assert.match(await ok(globTool, { pattern: "**/*.md" }), /\.hidden\/info\.md/);
    assert.ok((await grepTool.call({ pattern: "[" }, { cwd })).isError);
    console.log(fallback ? "✓ search with empty PATH" : "✓ search with inherited PATH");
  }

  const alias = join(root, "workspace-alias");
  await symlink(cwd, alias, process.platform === "win32" ? "junction" : "dir");
  const throughAlias = await withHarness(spec(), () =>
    grepTool.call({ pattern: "needle", include: "*.ts" }, { cwd: alias }),
  );
  assert.ok(!throughAlias.isError);
  assert.match(String(throughAlias.content), /test\.ts/);
  assert.doesNotMatch(String(throughAlias.content), /SECRET/);
  const listedAlias = await withHarness(spec(), () => globTool.call({ pattern: "*.ts" }, { cwd: alias }));
  assert.ok(!listedAlias.isError);
  assert.match(String(listedAlias.content), /test\.ts/);
  assert.doesNotMatch(String(listedAlias.content), /generated\.ts/);

  await writeFile(join(cwd, "binary.bin"), Buffer.from([1, 0, 2, 3]));
  const rejected = await fileReadTool.call({ file_path: "binary.bin" }, { cwd, fileReads });
  assert.ok(rejected.isError);
  assert.match(String(rejected.content), /binary/i);
  assert.equal(fileReads.size, 0);
  await writeFile(join(cwd, "invalid.txt"), Buffer.from([0xc0, 0x80]));
  assert.ok((await fileReadTool.call({ file_path: "invalid.txt" }, { cwd })).isError);
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("你好\r\n下一行", "utf16le")]);
  await writeFile(join(cwd, "utf16.txt"), utf16);
  assert.match(await ok(fileReadTool, { file_path: "utf16.txt" }), /1\t你好\n2\t下一行/);
  assert.doesNotMatch(fileReadTool.searchHint ?? "", /pdf/i);
  await writeFile(
    join(cwd, "notes.ipynb"),
    JSON.stringify({
      cells: [
        { cell_type: "markdown", source: ["# Intro"] },
        { cell_type: "code", source: ["print(1)\n", "print(2)"], outputs: [{ data: { "image/png": "OMIT" } }] },
      ],
    }),
  );
  const cells = await ok(fileReadTool, { file_path: "notes.ipynb" });
  assert.match(cells, /Cell 1 \(markdown\)[\s\S]*# Intro[\s\S]*Cell 2 \(code\)[\s\S]*print\(2\)/);
  assert.doesNotMatch(cells, /OMIT/);
  assert.match(
    await ok(fileReadTool, { file_path: "notes.ipynb" }, spec({ config: { Read: { readNotebooks: false } } })),
    /OMIT/,
  );
  const text = Buffer.from("a".repeat(65535) + "你\r\n" + "row\r\n".repeat(200_000));
  await writeFile(join(cwd, "large.txt"), text);
  const slice = await ok(fileReadTool, { file_path: "large.txt", offset: 2, limit: 20 });
  assert.match(slice, /lines 2-21 of 200002/);
  assert.equal(fileReads.state(join(cwd, "large.txt"), text), "read");
  text[text.length - 1] = 1;
  assert.equal(fileReads.state(join(cwd, "large.txt"), text), "changed");
  const pixels = new PNG({ width: 1100, height: 1000 });
  pixels.data.fill(120);
  const original = PNG.sync.write(pixels, { deflateLevel: 0 });
  assert.ok(original.length > MAX_IMAGE_BYTES);
  await writeFile(join(cwd, "large.png"), original);
  const preview = await fileReadTool.call({ file_path: "large.png" }, { cwd });
  assert.ok(!preview.isError && Array.isArray(preview.content));
  const image = preview.content.find((block) => block.type === "image");
  assert.ok(image && image.source.type === "base64");
  const encoded = Buffer.from(image.source.data, "base64");
  assert.ok(encoded.length <= MAX_IMAGE_BYTES);
  const decoded = PNG.sync.read(encoded);
  assert.ok(decoded.width < pixels.width && decoded.height < pixels.height);
  const disabled = await withHarness(spec({ config: { Read: { resizeImages: false } } }), () =>
    fileReadTool.call({ file_path: "large.png" }, { cwd }),
  );
  assert.ok(disabled.isError);
  const invalid = spec({
    config: { Read: { maxResults: 1 }, Grep: { sortByMtime: true }, Glob: { resizeImages: false } },
  });
  assert.equal(toolConfigProblems(invalid, ["Read", "Grep", "Glob"]).length, 3);
  console.log("✓ binary rejection, notebook cells, paged reads, image scaling and tool settings");
} finally {
  if (path === undefined) delete process.env.PATH;
  else process.env.PATH = path;
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
}
