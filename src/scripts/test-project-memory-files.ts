/**
 * Project memory file names: `AGENTS.md` and `AGENT.md`.
 *
 * Covers the three layouts (only AGENT.md, only AGENTS.md, both), load order
 * across the directory chain, `agentMdExcludes` for each name, the `/memory`
 * target list, and the sandbox write deny for the project files.
 *
 * Run: node --import tsx src/scripts/test-project-memory-files.ts
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "easy-agent-memory-files-")));
const home = path.join(root, "home");
await mkdir(path.join(home, ".easy-agent"), { recursive: true });
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.EASY_AGENT_DISABLE_HOOKS = "1";

const { loadAgentMdContext } = await import("../context/agentMd.js");
const { collectMemoryTargets } = await import("../core/queryEngine/commands/memory.js");
const { buildSandboxProfile, DEFAULT_RESOLVED_SANDBOX_SETTINGS } = await import("../sandbox/index.js");
const { ensureMemoryDirExists, listMemoryFiles, readMemoryEntrypoint, writeProjectMemory } = await import(
  "../context/memory/memdir.js"
);
const { memoryWriteTool } = await import("../tools/memoryWriteTool.js");

const USER_SETTINGS = path.join(home, ".easy-agent", "settings.json");
const GLOBAL_AGENT_MD = path.join(home, ".easy-agent", "AGENT.md");

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

let seq = 0;
async function project(files: Record<string, string>): Promise<string> {
  const dir = path.join(root, `p${++seq}`);
  await mkdir(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await writeFile(path.join(dir, rel), content, "utf-8");
  }
  return dir;
}

const section = (filePath: string, content: string): string => `# Source: ${filePath}\n${content}`;

async function targetsOf(cwd: string): Promise<Array<{ label: string; path: string; exists: boolean }>> {
  return (await collectMemoryTargets(cwd)).map(({ label, path: p, exists }) => ({ label, path: p, exists }));
}

try {
  await writeFile(USER_SETTINGS, "{}\n", "utf-8");
  await writeFile(GLOBAL_AGENT_MD, "GLOBAL\n", "utf-8");

  await check("only AGENT.md: global, then each directory from the outermost, same as before", async () => {
    const dir = await project({ "AGENT.md": "ROOT\n", "sub/AGENT.md": "SUB\n" });
    const ctx = await loadAgentMdContext(path.join(dir, "sub"));
    assert.equal(
      ctx,
      [
        section(GLOBAL_AGENT_MD, "GLOBAL"),
        section(path.join(dir, "AGENT.md"), "ROOT"),
        section(path.join(dir, "sub", "AGENT.md"), "SUB"),
      ].join("\n\n"),
    );
  });

  await check("only AGENTS.md: the file is loaded", async () => {
    const dir = await project({ "AGENTS.md": "SHARED\n" });
    const ctx = await loadAgentMdContext(dir);
    assert.equal(
      ctx,
      [section(GLOBAL_AGENT_MD, "GLOBAL"), section(path.join(dir, "AGENTS.md"), "SHARED")].join("\n\n"),
    );
  });

  await check("both: AGENTS.md before AGENT.md in each directory, outer directories first", async () => {
    const dir = await project({
      "AGENTS.md": "ROOT-SHARED\n",
      "AGENT.md": "ROOT-OWN\n",
      "sub/AGENTS.md": "SUB-SHARED\n",
      "sub/AGENT.md": "SUB-OWN\n",
    });
    const ctx = await loadAgentMdContext(path.join(dir, "sub"));
    assert.equal(
      ctx,
      [
        section(GLOBAL_AGENT_MD, "GLOBAL"),
        section(path.join(dir, "AGENTS.md"), "ROOT-SHARED"),
        section(path.join(dir, "AGENT.md"), "ROOT-OWN"),
        section(path.join(dir, "sub", "AGENTS.md"), "SUB-SHARED"),
        section(path.join(dir, "sub", "AGENT.md"), "SUB-OWN"),
      ].join("\n\n"),
    );
  });

  await check("global memory stays ~/.easy-agent/AGENT.md only", async () => {
    await writeFile(path.join(home, ".easy-agent", "AGENTS.md"), "GLOBAL-SHARED\n", "utf-8");
    const dir = await project({});
    const ctx = await loadAgentMdContext(dir);
    await rm(path.join(home, ".easy-agent", "AGENTS.md"));
    assert.equal(ctx, section(GLOBAL_AGENT_MD, "GLOBAL"));
  });

  await check("agentMdExcludes: each name is matched by its own pattern", async () => {
    const dir = await project({ "AGENTS.md": "SHARED\n", "AGENT.md": "OWN\n" });
    await writeFile(USER_SETTINGS, JSON.stringify({ agentMdExcludes: ["**/AGENTS.md"] }), "utf-8");
    let ctx = await loadAgentMdContext(dir);
    assert.ok(!ctx.includes("SHARED") && ctx.includes("OWN"), "**/AGENTS.md drops only AGENTS.md");
    await writeFile(USER_SETTINGS, JSON.stringify({ agentMdExcludes: ["**/AGENT.md"] }), "utf-8");
    ctx = await loadAgentMdContext(dir);
    assert.ok(
      ctx.includes("SHARED") && !ctx.includes("OWN") && !ctx.includes("GLOBAL"),
      "**/AGENT.md drops AGENT.md files only",
    );
    await writeFile(USER_SETTINGS, JSON.stringify({ agentMdExcludes: [path.join(dir, "AGENTS.md")] }), "utf-8");
    ctx = await loadAgentMdContext(dir);
    assert.ok(!ctx.includes("SHARED") && ctx.includes("OWN"), "absolute path drops that AGENTS.md");
    await writeFile(USER_SETTINGS, "{}\n", "utf-8");
  });

  await check("/memory: a project without memory files offers the project AGENT.md, as before", async () => {
    const dir = await project({});
    assert.deepEqual(await targetsOf(dir), [
      { label: "global AGENT.md", path: GLOBAL_AGENT_MD, exists: true },
      { label: "project AGENT.md", path: path.join(dir, "AGENT.md"), exists: false },
    ]);
  });

  await check("/memory: only AGENTS.md lists it and offers no empty AGENT.md", async () => {
    const dir = await project({ "AGENTS.md": "SHARED\n" });
    assert.deepEqual(await targetsOf(dir), [
      { label: "global AGENT.md", path: GLOBAL_AGENT_MD, exists: true },
      { label: "project AGENTS.md", path: path.join(dir, "AGENTS.md"), exists: true },
    ]);
  });

  await check("/memory: both files and an ancestor AGENTS.md are listed in load order", async () => {
    const dir = await project({ "AGENTS.md": "ROOT\n", "sub/AGENTS.md": "S\n", "sub/AGENT.md": "O\n" });
    assert.deepEqual(await targetsOf(path.join(dir, "sub")), [
      { label: "global AGENT.md", path: GLOBAL_AGENT_MD, exists: true },
      { label: "AGENTS.md", path: path.join(dir, "AGENTS.md"), exists: true },
      { label: "project AGENTS.md", path: path.join(dir, "sub", "AGENTS.md"), exists: true },
      { label: "project AGENT.md", path: path.join(dir, "sub", "AGENT.md"), exists: true },
    ]);
  });

  await check("sandbox: sandboxed commands cannot rewrite the project AGENTS.md or AGENT.md", async () => {
    const dir = await project({});
    const profile = buildSandboxProfile({
      cwd: dir,
      settings: { ...DEFAULT_RESOLVED_SANDBOX_SETTINGS, enabled: true },
      permissions: { allow: [], deny: [] },
    });
    assert.ok(profile.filesystem.denyWrite.includes(path.join(dir, "AGENTS.md")));
    assert.ok(profile.filesystem.denyWrite.includes(path.join(dir, "AGENT.md")));
  });

  await check("project topics survive slug collisions, shared descriptions and concurrent writes", async () => {
    const cwd = await project({});
    const save = (name: string, content: string) =>
      writeProjectMemory({ cwd, name, description: "shared", type: "project", content });
    const entries = await Promise.all([save("会议计划", "dates"), save("会议", "notes"), save("Memory", "policy")]);
    assert.equal(new Set(entries.map((entry) => entry.fileName.toLowerCase())).size, 3);
    for (const entry of entries) {
      assert.notEqual(entry.fileName.toLowerCase(), "memory.md");
      assert.equal(entry.updatedExisting, false);
      assert.equal(entry.indexed, true);
      assert.ok((await readMemoryEntrypoint(cwd))?.includes(`(${entry.fileName})`));
    }
    const updated = await save("会议", "new notes");
    assert.equal(updated.updatedExisting, true);
    assert.equal(updated.fileName, entries[1].fileName);
    const topics = await listMemoryFiles(cwd);
    assert.equal(topics.length, 3);
    assert.deepEqual(Object.fromEntries(topics.map((doc) => [doc.title, doc.body])), {
      会议计划: "dates",
      会议: "new notes",
      Memory: "policy",
    });
  });

  await check(
    "MemoryWrite owns frontmatter, distinguishes creation from replacement and leaves other files alone",
    async () => {
      const cwd = await project({});
      const dir = await ensureMemoryDirExists(cwd);
      const note = { name: "Notation", type: "feedback", description: "units", file_name: "units.md" };
      const header = "---\nname: Notation\ndescription: units\ntype: feedback\n---";
      const save = (content: string, options = {}) => memoryWriteTool.call({ ...note, content, ...options }, { cwd });
      const receipt = String((await save(header + "\n\nmetric")).content);
      assert.match(receipt, /^Saved .*Indexed in MEMORY.md/);
      assert.match(receipt, /topic header was checked.*managed memory store.*Do not use Read or shell/);
      assert.ok(!receipt.includes(dir));
      assert.equal(await readFile(path.join(dir, "units.md"), "utf8"), header + "\n\nmetric\n");
      const example = "---\ntitle: example\n---\nbody";
      assert.match(String((await save(example)).content), /^Updated /);
      assert.equal((await save("other", { name: "Requests" })).isError, true);
      assert.equal((await save("duplicate", { file_name: "unrelated.md" })).isError, true);
      assert.equal((await save(header)).isError, true);
      assert.equal((await listMemoryFiles(cwd))[0].body, example);
      await writeFile(path.join(dir, "manual.md"), "unmanaged");
      assert.equal((await save("overwrite", { name: "Manual", file_name: "manual.md" })).isError, true);
      assert.equal(await readFile(path.join(dir, "manual.md"), "utf8"), "unmanaged");
      const auto = await writeProjectMemory({
        cwd,
        name: "Manual",
        type: "project",
        description: "scope",
        content: "other",
      });
      assert.notEqual(auto.fileName, "manual.md");
    },
  );

  await check(
    "a fresh session gets the saved index entry, without the full body or another project's notes",
    async () => {
      const { createSessionPromptContext } = await import("../context/sessionPromptContext.js");
      const cwd = await project({});
      const note = { type: "feedback", name: "Units", description: "Project uses SI", content: "private body text" };
      const saved = await memoryWriteTool.call(note, { cwd });
      assert.equal(saved.isError, undefined);
      const next = await createSessionPromptContext({ cwd }).prepareTurn();
      assert.match(next.systemParts.join("\n"), /Project uses SI/);
      assert.doesNotMatch(next.systemParts.join("\n"), /private body text/);
      const other = await createSessionPromptContext({ cwd: await project({}) }).prepareTurn();
      assert.doesNotMatch(other.systemParts.join("\n"), /Project uses SI/);
    },
  );

  await check("a saved topic outside the index budget is reported as such", async () => {
    const cwd = await project({});
    const saved = await memoryWriteTool.call(
      { name: "Oversized", type: "reference", description: "a".repeat(26_000), content: "topic body" },
      { cwd },
    );
    assert.match(String(saved.content), /^Saved .*omits this topic/);
    assert.equal((await listMemoryFiles(cwd))[0].body, "topic body");
  });

  await check("legacy nested topics update in place and remain a single Markdown link", async () => {
    const cwd = await project({});
    const dir = await ensureMemoryDirExists(cwd);
    const folder = path.join(dir, "phase 1");
    await mkdir(folder);
    const filePath = path.join(folder, "draft (#1).md");
    const name = "Guide ](notes)";
    await writeFile(filePath, `---\nname: ${name}\ndescription: old\ntype: feedback\n---\nold body\n`);
    const saved = await writeProjectMemory({
      cwd,
      name,
      description: "new\nhook",
      type: "feedback",
      content: "new body",
    });
    assert.equal(saved.filePath, filePath);
    assert.ok(saved.updatedExisting && saved.indexed);
    assert.equal((await listMemoryFiles(cwd))[0].body, "new body");
    assert.equal(
      await readMemoryEntrypoint(cwd),
      "# Project Memory\n\n- [Guide \\](notes)](phase%201/draft%20%28%231%29.md) — new hook",
    );
  });

  await check("automatic names handle punctuation and reserved device names", async () => {
    const cwd = await project({});
    for (const name of [".", ".foo", "COM1", "nul", "PRN"]) {
      const saved = await writeProjectMemory({ cwd, name, type: "project", description: "hook", content: "body" });
      assert.match(saved.fileName, /^[a-z0-9_-]+\.md$/);
      assert.doesNotMatch(saved.fileName, /^(com1|nul|prn)\./i);
      assert.equal(saved.indexed, true);
    }
  });

  await check("MemoryWrite confines explicit topic names to safe files in the project memory directory", async () => {
    const cwd = await project({});
    const dir = await ensureMemoryDirExists(cwd);
    const other = path.join(dir, "..", "other.md");
    await writeFile(other, "outside");
    const names = [
      "../other.md",
      "..\\other.md",
      "sub/topic.md",
      "MEMORY.md",
      "memory.md",
      "NUL.md",
      "com1.md",
      "name\nlink.md",
      "file.txt",
      other,
    ];
    if (process.platform !== "win32") {
      await symlink(other, path.join(dir, "linked.md"));
      names.push("linked.md");
    }
    for (const file_name of names) {
      const result = await memoryWriteTool.call(
        { name: "topic", type: "project", description: "desc", file_name, content: "body" },
        { cwd },
      );
      assert.equal(result.isError, true, file_name);
    }
    assert.equal(await readFile(other, "utf8"), "outside");
    assert.equal(await readMemoryEntrypoint(cwd), "# Project Memory");
    assert.deepEqual(await listMemoryFiles(cwd), []);
  });

  console.log(`\nproject memory files: ${passed} passed`);
} finally {
  await rm(root, { recursive: true, force: true });
}
