/**
 * Opening private and workspace files refuses a symbolic link at the last path component on every
 * platform. The fallback without `O_NOFOLLOW` (Windows) is exercised here on every platform too.
 */
import assert from "node:assert/strict";
import { closeSync, constants, readFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { appendPrivateFile, appendPrivateFileSync, createPrivateFileIfMissing } from "../utils/privateData.js";
import { createNoFollowOpener } from "../utils/noFollowOpen.js";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "easy-agent-nofollow-"));
let passed = 0;

async function check(name: string, run: () => Promise<void> | void): Promise<void> {
  await run();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

async function rejectsWithLoop(run: () => Promise<unknown>, label: string): Promise<void> {
  await assert.rejects(run, (error: NodeJS.ErrnoException) => {
    assert.ok(error.code === "ELOOP" || error.code === "EMLINK", `${label}: ${error.code} ${error.message}`);
    return true;
  });
}

function throwsWithLoop(run: () => unknown, label: string): void {
  assert.throws(run, (error: NodeJS.ErrnoException) => {
    assert.ok(error.code === "ELOOP" || error.code === "EMLINK", `${label}: ${error.code} ${error.message}`);
    return true;
  });
}

try {
  const outside = path.join(root, "outside.txt");
  await fs.writeFile(outside, "outside\n");
  const link = path.join(root, "link.txt");
  const dangling = path.join(root, "dangling.txt");
  const danglingTarget = path.join(root, "created-through-link.txt");
  let linked = true;
  try {
    await fs.symlink(outside, link);
    await fs.symlink(danglingTarget, dangling);
  } catch {
    linked = false; // Windows without the symlink privilege.
  }

  const openers = [
    { label: "platform", opener: createNoFollowOpener(constants.O_NOFOLLOW) },
    { label: "without O_NOFOLLOW", opener: createNoFollowOpener(undefined) },
  ];
  for (const { label, opener } of openers) {
    const regular = path.join(root, `regular-${label.replace(/\W+/g, "-")}.txt`);
    await fs.writeFile(regular, "regular\n");

    await check(`${label}: opens a regular file`, async () => {
      const handle = await opener.open(regular, constants.O_RDONLY);
      try {
        assert.equal(await handle.readFile("utf8"), "regular\n");
      } finally {
        await handle.close();
      }
      closeSync(opener.openSync(regular, constants.O_RDONLY));
    });

    await check(`${label}: creates a missing file`, async () => {
      const created = `${regular}.new`;
      const handle = await opener.open(created, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
      await handle.close();
      const createdSync = `${regular}.sync`;
      closeSync(opener.openSync(createdSync, constants.O_WRONLY | constants.O_CREAT, 0o600));
      assert.ok((await fs.lstat(created)).isFile());
      assert.ok((await fs.lstat(createdSync)).isFile());
    });

    if (!linked) continue;
    await check(`${label}: refuses a link for reading`, async () => {
      await rejectsWithLoop(() => opener.open(link, constants.O_RDONLY), label);
      throwsWithLoop(() => opener.openSync(link, constants.O_RDONLY), label);
    });
    await check(`${label}: refuses a link for appending`, async () => {
      await rejectsWithLoop(() => opener.open(link, constants.O_WRONLY | constants.O_APPEND), label);
      throwsWithLoop(() => opener.openSync(link, constants.O_WRONLY | constants.O_APPEND), label);
      assert.equal(readFileSync(outside, "utf8"), "outside\n", "the link target is untouched");
    });
    await check(`${label}: does not create a file through a dangling link`, async () => {
      await rejectsWithLoop(() => opener.open(dangling, constants.O_WRONLY | constants.O_CREAT, 0o600), label);
      throwsWithLoop(() => opener.openSync(dangling, constants.O_WRONLY | constants.O_CREAT, 0o600), label);
      await assert.rejects(fs.lstat(danglingTarget), { code: "ENOENT" });
    });
  }

  if (linked) {
    await check("private data helpers refuse a link", async () => {
      await assert.rejects(() => appendPrivateFile(link, "x"));
      assert.throws(() => appendPrivateFileSync(link, "x"));
      await assert.rejects(() => createPrivateFileIfMissing(link));
      await assert.rejects(() => appendPrivateFile(dangling, "x"));
      assert.equal(readFileSync(outside, "utf8"), "outside\n");
      await assert.rejects(fs.lstat(danglingTarget), { code: "ENOENT" });
    });
  } else {
    console.log("  - symbolic links unavailable here; link checks skipped");
  }

  console.log(`No-follow open: ${passed} passed`);
} finally {
  process.chdir(os.tmpdir());
  await fs.rm(root, { recursive: true, force: true });
}
