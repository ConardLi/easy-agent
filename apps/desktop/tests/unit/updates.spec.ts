import { EventEmitter } from "node:events";
import { expect, test } from "@playwright/test";
import { UpdateService, type UpdaterLike } from "../../src/main/services/updates";
import type { UpdateStatus } from "../../src/shared/contract";

/**
 * Stands in for electron-updater's autoUpdater against a release feed: a
 * check reads `latest.yml`, and a newer version than the running one is
 * announced, downloaded with progress, and reported as downloaded, in the
 * order electron-updater emits those events.
 */
class FakeUpdater extends EventEmitter implements UpdaterLike {
  feed: string | Error;
  checks = 0;
  installs = 0;
  constructor(
    readonly currentVersion: string,
    feed: string | Error,
  ) {
    super();
    this.feed = feed;
  }

  async checkForUpdates() {
    this.checks++;
    this.emit("checking-for-update");
    await Promise.resolve();
    if (this.feed instanceof Error) {
      this.emit("error", this.feed);
      throw this.feed;
    }
    const version = /^version:\s*(\S+)/m.exec(this.feed)?.[1];
    if (!version) throw new Error("latest.yml has no version");
    if (!newer(version, this.currentVersion)) {
      this.emit("update-not-available", { version });
      return { downloadPromise: null };
    }
    this.emit("update-available", { version });
    const downloadPromise = (async () => {
      await Promise.resolve();
      this.emit("download-progress", { percent: 42.7 });
      await Promise.resolve();
      this.emit("update-downloaded", { version });
    })();
    return { downloadPromise };
  }

  quitAndInstall() {
    this.installs++;
  }
}

const newer = (a: string, b: string) => {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  for (let i = 0; i < 3; i++) if (x![i] !== y![i]) return x![i]! > y![i]!;
  return false;
};

const LATEST_YML = (version: string) =>
  `version: ${version}\nfiles:\n  - url: easy-agent-${version}-mac-arm64.zip\n    sha512: c2hhNTEy\n    size: 1\npath: easy-agent-${version}-mac-arm64.zip\nreleaseDate: '2026-12-01T00:00:00.000Z'\n`;

function service(updater: UpdaterLike | null, automatic = () => true, extra: { firstCheckDelayMs?: number; intervalMs?: number } = {}) {
  const seen: UpdateStatus[] = [];
  const svc = new UpdateService({ updater, unsupportedReason: "开发版本不检查更新", automatic, onStatus: (s) => seen.push(s), now: () => 1000, ...extra });
  return { svc, seen };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test("a higher version in the feed is found, downloaded, and reported ready to install", async () => {
  const updater = new FakeUpdater("0.1.0", LATEST_YML("0.2.0"));
  const { svc, seen } = service(updater);
  expect(svc.status).toEqual({ state: "idle" });

  await svc.check();
  await settle();
  expect(seen.map((s) => s.state)).toEqual(["checking", "checking", "downloading", "downloading", "ready"]);
  expect(seen).toContainEqual({ state: "downloading", version: "0.2.0", percent: 42 });
  expect(svc.status).toEqual({ state: "ready", version: "0.2.0" });

  // A ready update is not checked again, and installing restarts into it.
  await svc.check();
  expect(updater.checks).toBe(1);
  expect(svc.install()).toBe(true);
  expect(updater.installs).toBe(1);
});

test("the same or an older version in the feed reports the app as up to date", async () => {
  for (const version of ["0.1.0", "0.0.9"]) {
    const updater = new FakeUpdater("0.1.0", LATEST_YML(version));
    const { svc } = service(updater);
    expect(await svc.check()).toEqual({ state: "latest", checkedAt: 1000 });
    expect(svc.install()).toBe(false);
    expect(updater.installs).toBe(0);
  }
});

test("a failed check is reported with the first line of its message", async () => {
  const updater = new FakeUpdater("0.1.0", new Error("HttpError: 404\nCannot find latest.yml in the latest release artifacts"));
  const { svc } = service(updater);
  expect(await svc.check()).toEqual({ state: "error", message: "HttpError: 404" });
  // The next check can succeed.
  updater.feed = LATEST_YML("0.1.0");
  expect((await svc.check()).state).toBe("latest");
});

test("development and unpackaged runs never check", async () => {
  const { svc, seen } = service(null);
  svc.schedule();
  expect(await svc.check()).toEqual({ state: "unsupported", reason: "开发版本不检查更新" });
  expect(svc.install()).toBe(false);
  expect(seen).toEqual([]);
});

test("automatic checks follow the preference; a manual check runs either way", async () => {
  let automatic = false;
  const updater = new FakeUpdater("0.1.0", LATEST_YML("0.1.0"));
  const { svc } = service(updater, () => automatic, { firstCheckDelayMs: 5, intervalMs: 5 });

  svc.schedule();
  await settle();
  expect(updater.checks).toBe(0);
  await svc.check();
  expect(updater.checks).toBe(1);

  automatic = true;
  svc.schedule();
  await settle();
  expect(updater.checks).toBeGreaterThanOrEqual(2);

  automatic = false;
  svc.schedule();
  const after = updater.checks;
  await settle();
  expect(updater.checks).toBe(after);
  svc.dispose();
});

test("concurrent checks share one request to the feed", async () => {
  const updater = new FakeUpdater("0.1.0", LATEST_YML("0.1.0"));
  const { svc } = service(updater);
  const [a, b] = await Promise.all([svc.check(), svc.check()]);
  expect(a).toEqual(b);
  expect(updater.checks).toBe(1);
});
