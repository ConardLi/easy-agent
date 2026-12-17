import { expect, test } from "@playwright/test";
import { displayPath, splitCommand } from "../../src/renderer/features/customize/model";
import { basename, dirname, relativeTo } from "../../src/renderer/lib/format";

/** Paths are built from parts so the same cases read for both platforms. */
const posix = (...parts: string[]) => `/${parts.join("/")}`;
const win = (...parts: string[]) => `C:\\${parts.join("\\")}`;
const winFwd = (...parts: string[]) => `c:/${parts.join("/")}`;

test("basename and dirname accept both separators", () => {
  expect(basename(posix("a", "b", "c.ts"))).toBe("c.ts");
  expect(dirname(posix("a", "b", "c.ts"))).toBe(posix("a", "b"));
  expect(basename(win("work", "demo", "README.md"))).toBe("README.md");
  expect(dirname(win("work", "demo", "README.md"))).toBe(win("work", "demo"));
  expect(basename("README.md")).toBe("README.md");
  expect(dirname("README.md")).toBe("");
});

test("relativeTo keeps POSIX paths exact and compares Windows paths loosely", () => {
  const repo = posix("srv", "repo");
  expect(relativeTo(posix("srv", "repo", "src", "a.ts"), repo)).toBe("src/a.ts");
  expect(relativeTo(repo, repo)).toBe("");
  expect(relativeTo(posix("srv", "repo-other", "a.ts"), repo)).toBeNull();
  expect(relativeTo(posix("srv", "Repo", "a.ts"), repo)).toBeNull();
  expect(relativeTo(win("Work", "Repo", "src", "a.ts"), win("work", "repo"))).toBe("src/a.ts");
  expect(relativeTo(winFwd("Work", "Repo", "src", "a.ts"), `${win("Work", "Repo")}\\`)).toBe("src/a.ts");
  expect(relativeTo(win("Other", "a.ts"), win("Work", "Repo"))).toBeNull();
});

test("displayPath shows workspace, home and Easy Agent paths the same way on every platform", () => {
  const home = posix("home", "me");
  expect(displayPath(posix("srv", "repo", "AGENTS.md"), posix("srv", "repo"), home)).toBe("AGENTS.md");
  expect(displayPath(posix("home", "me", "notes.md"), posix("srv", "repo"), home)).toBe("~/notes.md");
  expect(displayPath(posix("home", "me", "docs", "a.md"), posix("srv", "repo"))).toBe("~/docs/a.md");
  expect(displayPath(win("Users", "me", "repo", "AGENTS.md"), win("Users", "me", "repo"), win("Users", "me"))).toBe("AGENTS.md");
  expect(displayPath(win("Users", "me", ".easy-agent", "skills", "x", "SKILL.md"), win("Work", "Repo"))).toBe("~/.easy-agent/skills/x/SKILL.md");
  expect(displayPath(win("Users", "me", "docs", "a.md"), win("Work", "Repo"))).toBe("~/docs/a.md");
});

test("splitCommand keeps quoted paths with spaces together", () => {
  const node = win("Program Files", "nodejs", "node.exe");
  const server = win("a b", "server.mjs");
  expect(splitCommand("npx -y @modelcontextprotocol/server-github")).toEqual(["npx", "-y", "@modelcontextprotocol/server-github"]);
  expect(splitCommand(`"${node}" "${server}" --flag`)).toEqual([node, server, "--flag"]);
  expect(splitCommand("  node  'my server.js'  ")).toEqual(["node", "my server.js"]);
  expect(splitCommand('node ""')).toEqual(["node", ""]);
  expect(splitCommand("")).toEqual([]);
});
