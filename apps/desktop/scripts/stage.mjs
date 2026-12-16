// Stages what a packaged app carries outside its asar archive, for one platform and architecture:
//
//   .stage/<platform>-<arch>/eagent    the repository's eagent package as npm publishes it (`npm pack`),
//                                      with the runtime dependencies the repository lockfile pins
//   .stage/<platform>-<arch>/ripgrep   the ripgrep release pinned in scripts/ripgrep.json, checked against its SHA-256
//
// electron-builder copies both into the app's resources folder (see electron-builder.yml).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const APP_DIR = resolve(fileURLToPath(new URL("..", import.meta.url)));
export const REPO_DIR = resolve(APP_DIR, "../..");
export const stageDir = (platform, arch) => join(APP_DIR, ".stage", `${platform}-${arch}`);
export const readRipgrepPin = () => JSON.parse(readFileSync(join(APP_DIR, "scripts", "ripgrep.json"), "utf8"));

// Windows' own bsdtar; a GNU tar earlier on PATH would read `C:` in a path as a remote host.
const TAR = process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";

/** Run npm: the one running this script when there is one, otherwise the one on PATH. */
function npm(args, cwd) {
  const cli = process.env.npm_execpath;
  const options = { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] };
  if (cli?.endsWith(".js")) return execFileSync(process.execPath, [cli, ...args], options);
  return execFileSync(process.platform === "win32" ? "npm.cmd" : "npm", args, { ...options, shell: process.platform === "win32" });
}

/** The published files of the repository's eagent package, with its locked runtime dependencies. Returns its version. */
export function stageAgent(platform, arch) {
  const manifest = JSON.parse(readFileSync(join(REPO_DIR, "package.json"), "utf8"));
  if (!existsSync(join(REPO_DIR, manifest.bin.eagent))) throw new Error("eagent is not built; run `npm run build` at the repository root first");
  const target = join(stageDir(platform, arch), "eagent");
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });

  const packDir = mkdtempSync(join(tmpdir(), "easy-agent-pack-"));
  try {
    // The root build already ran; without --ignore-scripts, prepack would type-check and rebuild it.
    const [{ filename }] = JSON.parse(npm(["pack", "--json", "--ignore-scripts", "--pack-destination", packDir], REPO_DIR));
    execFileSync(TAR, ["-xzf", join(packDir, filename), "-C", target, "--strip-components=1"]);
  } finally {
    rmSync(packDir, { recursive: true, force: true });
  }

  cpSync(join(REPO_DIR, "package-lock.json"), join(target, "package-lock.json"));
  npm(["ci", "--omit=dev", "--ignore-scripts", "--no-bin-links", "--no-audit", "--no-fund"], target);
  rmSync(join(target, "package-lock.json"));
  rmSync(join(target, "node_modules", ".package-lock.json"), { force: true });
  pruneSandboxHelpers(target, platform, arch);
  return manifest.version;
}

/**
 * The sandbox runtime ships helpers for every platform: seccomp filters for
 * Linux and a launcher for Windows. Keep only the target's, so a macOS build
 * carries (and signs) no foreign executables.
 */
function pruneSandboxHelpers(agentDir, platform, arch) {
  const vendor = join(agentDir, "node_modules", "@anthropic-ai", "sandbox-runtime", "vendor");
  const keep = platform === "linux" ? join("seccomp", arch) : platform === "win32" ? join("srt-win", arch) : null;
  for (const kind of ["seccomp", "srt-win"]) {
    const dir = join(vendor, kind);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory() && join(kind, name) !== keep) rmSync(path, { recursive: true, force: true });
    }
  }
}

/** The pinned ripgrep for the target, downloaded once and checked against its SHA-256. Returns its version. */
export async function stageRipgrep(platform, arch) {
  const pin = readRipgrepPin();
  const entry = pin.targets[`${platform}-${arch}`];
  if (!entry) throw new Error(`scripts/ripgrep.json has no ripgrep for ${platform}-${arch}`);
  const exe = platform === "win32" ? "rg.exe" : "rg";
  const target = join(stageDir(platform, arch), "ripgrep");
  const stamp = join(stageDir(platform, arch), "ripgrep.sha256");
  if (existsSync(join(target, exe)) && existsSync(stamp) && readFileSync(stamp, "utf8").trim() === entry.sha256) return pin.version;

  const url = pin.url.replace("{version}", pin.version).replace("{file}", entry.file);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Downloading ${url} failed: HTTP ${response.status}`);
  const data = Buffer.from(await response.arrayBuffer());
  const actual = createHash("sha256").update(data).digest("hex");
  if (actual !== entry.sha256) throw new Error(`${entry.file}: SHA-256 is ${actual}, scripts/ripgrep.json pins ${entry.sha256}`);

  // The archive and what it unpacks to each get their own empty folder.
  const work = mkdtempSync(join(tmpdir(), "easy-agent-ripgrep-"));
  try {
    const archive = join(work, "download", entry.file);
    const unpacked = join(work, "unpacked");
    mkdirSync(join(work, "download"));
    mkdirSync(unpacked);
    writeFileSync(archive, data);
    if (entry.file.endsWith(".zip") && process.platform === "linux") execFileSync("unzip", ["-q", archive, "-d", unpacked]);
    else execFileSync(TAR, ["-xf", archive, "-C", unpacked]);
    const folder = join(unpacked, entry.file.replace(/\.(?:tar\.gz|zip)$/, ""));
    rmSync(target, { recursive: true, force: true });
    mkdirSync(target, { recursive: true });
    for (const name of [exe, "LICENSE-MIT", "UNLICENSE", "COPYING"]) cpSync(join(folder, name), join(target, name));
    chmodSync(join(target, exe), 0o755);
    writeFileSync(stamp, `${entry.sha256}\n`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return pin.version;
}
