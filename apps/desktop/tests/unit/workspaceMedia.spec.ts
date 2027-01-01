import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "@playwright/test";
import { readWorkspaceMedia } from "../../src/main/services/workspaceMedia";
import { mediaDestination } from "../../src/shared/workspaceMedia";

let parent: string;
let root: string;
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

test.beforeEach(() => {
  parent = realpathSync.native(mkdtempSync(join(tmpdir(), "ea-media-")));
  root = join(parent, "室内设计");
  mkdirSync(join(root, "outputs"), { recursive: true });
});
test.afterEach(() => rmSync(parent, { recursive: true, force: true }));

test("workspace images resolve relative, absolute and encoded file URLs including Chinese and spaces", async () => {
  const path = join(root, "outputs", "静态 预览.png");
  writeFileSync(path, png);
  for (const url of ["outputs/静态 预览.png", "./outputs/静态%20预览.png", path, pathToFileURL(path).href]) {
    const media = await readWorkspaceMedia(root, url);
    expect(media?.mimeType).toBe("image/png");
    expect(Buffer.from(media!.bytes)).toEqual(png);
  }
  if (process.platform === "win32") expect((await readWorkspaceMedia(root, path.replace("outputs", "OUTPUTS")))?.mimeType).toBe("image/png");
  expect(mediaDestination("file:///C:/my%20project/demo.svg")).toMatchObject({ path: "C:/my project/demo.svg", mimeType: "image/svg+xml" });
  writeFileSync(join(root, "motion.svg"), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  expect((await readWorkspaceMedia(root, "motion.svg"))?.mimeType).toBe("image/svg+xml");
  expect(mediaDestination("film.mp4")).toMatchObject({ video: true, mimeType: "video/mp4" });
});

test("no external requests, hidden paths, traversal, executable protocols or alternate data streams", () => {
  const blocked = [
    "https://host/a.png",
    "//host/a.png",
    "file://host/a.png",
    String.raw`\\host\a.png`,
    "javascript:foo.png",
    "data:image/png,a.png",
    "../a.png",
    "a/%2e%2e/a.png",
    ".env",
    ".secret.png",
    "a/.keys/key.jpg",
    "a.png:payload.gif",
    "%00.jpg",
    "%%.jpg",
    "config.json",
    "image.svg.html",
  ];
  for (const url of blocked) expect(mediaDestination(url), url).toBeNull();
});

test("workspace reads reject links, unrelated files, oversized payloads, and mismatched media types", async () => {
  const outside = join(parent, "outside.png");
  writeFileSync(outside, png);
  linkSync(outside, join(root, "alias.png"));
  writeFileSync(join(root, "secrets.png"), "not an image");
  writeFileSync(join(root, "large.png"), png);
  truncateSync(join(root, "large.png"), 8 * 1024 * 1024 + 1);
  mkdirSync(join(root, "folder.jpg"));
  for (const url of ["missing.png", "folder.jpg", "large.png", "secrets.png", outside, pathToFileURL(outside).href, "alias.png"])
    expect(await readWorkspaceMedia(root, url), url).toBeNull();
  const other = join(parent, "other");
  mkdirSync(other);
  const src = join(other, "new.png");
  writeFileSync(src, png);
  symlinkSync(other, join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
  expect(await readWorkspaceMedia(root, "linked/new.png")).toBeNull();
  if (process.platform !== "win32") {
    symlinkSync(src, join(root, "link.png"));
    expect(await readWorkspaceMedia(root, "link.png")).toBeNull();
  }
});
