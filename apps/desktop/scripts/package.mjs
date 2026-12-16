// Packages the built app (`npm run build`) with electron-builder after staging the Agent and ripgrep.
//
//   node scripts/package.mjs [--dir] [--mac | --win | --linux] [--x64] [--arm64]
//
// The platform defaults to this machine's. Without an architecture, `--dir` builds this machine's
// and installers build every architecture the platform ships (macOS: arm64 and x64; Windows and Linux: x64).
// Nothing is published; the release workflow uploads the files in release/.
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { APP_DIR, stageAgent, stageRipgrep } from "./stage.mjs";

const args = process.argv.slice(2);
const dir = args.includes("--dir");
const platform = args.includes("--mac") ? "darwin" : args.includes("--win") ? "win32" : args.includes("--linux") ? "linux" : process.platform;
const SHIPPED_ARCHS = { darwin: ["arm64", "x64"], win32: ["x64"], linux: ["x64"] };
const requested = ["x64", "arm64"].filter((arch) => args.includes(`--${arch}`));
const archs = requested.length ? requested : dir ? [process.arch] : SHIPPED_ARCHS[platform];
if (!archs) throw new Error(`Unsupported platform ${platform}`);

for (const arch of archs) {
  const agent = stageAgent(platform, arch);
  const ripgrep = await stageRipgrep(platform, arch);
  console.log(`staged ${platform}-${arch}: eagent ${agent}, ripgrep ${ripgrep}`);
}

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
// Without a certificate the build is unsigned, instead of picking up whatever identity this machine's keychain holds.
if (!env.CSC_LINK && !env.CSC_NAME && !env.WIN_CSC_LINK) env.CSC_IDENTITY_AUTO_DISCOVERY = "false";

const builder = join(APP_DIR, "node_modules", "electron-builder", "cli.js");
const platformFlag = { darwin: "--mac", win32: "--win", linux: "--linux" }[platform];
// electron-builder renames Electron's executable and edits its Info.plist, which breaks Electron's own signature.
// Without a certificate, sign ad hoc so macOS reports a downloaded app as unverified instead of damaged.
const adHoc = platform === "darwin" && !env.CSC_LINK && !env.CSC_NAME ? ["--config.mac.identity=-"] : [];
const builderArgs = [platformFlag, ...(dir ? ["--dir"] : []), ...archs.map((arch) => `--${arch}`), ...adHoc, "--publish", "never"];
execFileSync(process.execPath, [builder, ...builderArgs], { cwd: APP_DIR, stdio: "inherit", env });
