import { expect, test } from "@playwright/test";
import { checkCloneUrl, repositoryName } from "../../src/main/services/clone";
import { customEditor, editorCommand, type EditorProbe, findEditors, resolveEditor } from "../../src/main/services/editors";
import { grepSummary } from "../../src/renderer/agent/tools";
import { shortPath } from "../../src/renderer/lib/format";
import { nextMode } from "../../src/renderer/lib/modes";

const probe = (platform: NodeJS.Platform, files: string[], path: string[] = []): EditorProbe => ({
  platform,
  exists: (p) => files.includes(p),
  path,
  home: "/Users/me",
});

test("installed editors are found as macOS apps or as commands on PATH", () => {
  const mac = findEditors(probe("darwin", ["/Applications/Cursor.app", "/Users/me/Applications/Zed.app"]));
  expect(mac.map((e) => [e.id, e.path])).toEqual([
    ["cursor", "/Applications/Cursor.app"],
    ["zed", "/Users/me/Applications/Zed.app"],
  ]);
  const linux = findEditors(probe("linux", ["/usr/bin/code", "/opt/bin/subl"], ["/usr/local/bin", "/usr/bin", "/opt/bin"]));
  expect(linux.map((e) => e.id)).toEqual(["vscode", "sublime"]);
  expect(findEditors(probe("linux", [], ["/usr/bin"]))).toEqual([]);
});

test("the editor preference picks a known editor, a chosen path, or the first one installed", () => {
  const installed = findEditors(probe("darwin", ["/Applications/Visual Studio Code.app", "/Applications/Zed.app"]));
  expect(resolveEditor("", installed)?.id).toBe("vscode");
  expect(resolveEditor("zed", installed)?.id).toBe("zed");
  expect(resolveEditor("/Applications/Nova.app", installed, () => true)).toEqual(customEditor("/Applications/Nova.app"));
  // A picked editor that is gone falls back to what is installed.
  expect(resolveEditor("/Applications/Gone.app", installed, () => false)?.id).toBe("vscode");
  expect(resolveEditor("", [])).toBeNull();
  expect(customEditor("/Applications/Nova.app").name).toBe("Nova");
});

test("editors open the folder through `open -a` on macOS and as a command elsewhere", () => {
  expect(editorCommand({ id: "zed", name: "Zed", path: "/Applications/Zed.app" }, "/w", "darwin")).toEqual({
    command: "open",
    args: ["-a", "/Applications/Zed.app", "/w"],
    shell: false,
  });
  expect(editorCommand({ id: "vscode", name: "Code", path: "/usr/bin/code" }, "/w", "linux")).toEqual({ command: "/usr/bin/code", args: ["/w"], shell: false });
  expect(editorCommand({ id: "vscode", name: "Code", path: "C:\\bin\\code.cmd" }, "C:\\my repo", "win32")).toEqual({
    command: '"C:\\bin\\code.cmd"',
    args: ['"C:\\my repo"'],
    shell: true,
  });
});

test("a clone address gives the folder name git would pick, and option-like addresses are refused", () => {
  expect(repositoryName("https://github.com/owner/repo.git")).toBe("repo");
  expect(repositoryName("https://github.com/owner/repo/")).toBe("repo");
  expect(repositoryName("git@github.com:owner/tool.git")).toBe("tool");
  expect(repositoryName("/srv/git/bare.git")).toBe("bare");
  expect(repositoryName("C:\\repos\\thing.git")).toBe("thing");
  expect(checkCloneUrl("https://github.com/owner/repo.git")).toBeNull();
  expect(checkCloneUrl("")).not.toBeNull();
  expect(checkCloneUrl("--upload-pack=touch /tmp/x")).not.toBeNull();
  expect(checkCloneUrl("https://a.com/b c")).not.toBeNull();
  expect(checkCloneUrl("https://")).not.toBeNull();
});

test("search results are summed up as hits and files", () => {
  expect(grepSummary("No matches found for pattern: x")).toBe("没有匹配");
  expect(grepSummary("src/a.ts:3:foo\nsrc/a.ts:9:foo")).toBe("2 处匹配");
  expect(grepSummary("src/a.ts:3:foo\nsrc/b.ts:1:foo\nsrc/b.ts:4:foo")).toBe("2 个文件 3 处");
  expect(grepSummary("12:only line numbers")).toBe("1 处匹配");
});

test("paths under home are written with ~, and the permission modes cycle in the composer's order", () => {
  expect(shortPath("/Users/me/code/app", "/Users/me")).toBe("~/code/app");
  expect(shortPath("/Users/me", "/Users/me")).toBe("~");
  expect(shortPath("/Users/meow/app", "/Users/me")).toBe("/Users/meow/app");
  expect(shortPath("C:\\Users\\Me\\app", "C:\\Users\\me")).toBe("~/app");
  expect(shortPath("/srv/app", "")).toBe("/srv/app");
  expect(nextMode("default")).toBe("plan");
  expect(nextMode("plan")).toBe("auto");
  expect(nextMode("auto")).toBe("default");
});
