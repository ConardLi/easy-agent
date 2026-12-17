// Writes THIRD_PARTY_LICENSES.txt: the license of every third-party component the packaged app carries.
//
//   node scripts/third-party-licenses.mjs           write the file
//   node scripts/third-party-licenses.mjs --check   fail when the committed file is not current
//
// Run `npm run build` first. Components:
//   - packages inlined into the main, preload, and renderer bundles (out/*/bundled-packages.json,
//     written by the plugin in electron.vite.config.ts), fonts included;
//   - the app's production dependencies, packed into app.asar (this project's lockfile);
//   - the bundled Agent, eagent, and its runtime dependencies (the repository lockfile), in resources/eagent;
//   - ripgrep, in resources/ripgrep;
//   - Electron. Chromium's notices stay in LICENSES.chromium.html, which electron-builder keeps
//     next to the executable (Windows, Linux) or moves into Contents/Resources (macOS).
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { APP_DIR, REPO_DIR, readRipgrepPin, stageRipgrep } from "./stage.mjs";

const OUTPUT = join(APP_DIR, "THIRD_PARTY_LICENSES.txt");

/** Licenses a shipped component may use. An `A OR B` expression needs one of them here. */
const ALLOWED = new Set(["MIT", "ISC", "BSD-2-Clause", "BSD-3-Clause", "Apache-2.0", "0BSD", "BlueOak-1.0.0", "CC0-1.0", "Unlicense", "Python-2.0", "OFL-1.1"]);
const allowed = (expression) =>
  expression
    .replace(/[()]/g, "")
    .split(/\s+OR\s+/)
    .some((id) => ALLOWED.has(id.trim()));

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
// Git may check text files out with CRLF on Windows; the output always uses LF.
const readText = (file) => readFileSync(file, "utf8").replace(/\r\n/g, "\n");
const LICENSE_FILE = /^(?:licen[cs]e|copying|unlicense)(?:[-.].*)?$/i;

function licenseTexts(dir) {
  return readdirSync(dir)
    .filter((name) => LICENSE_FILE.test(name))
    .sort()
    .map((name) => readText(join(dir, name)).trim());
}

const repositoryOf = (manifest) => {
  const repo = typeof manifest.repository === "string" ? manifest.repository : manifest.repository?.url;
  return repo ? repo.replace(/^git\+/, "").replace(/\.git$/, "") : "";
};
const authorOf = (manifest) => (typeof manifest.author === "string" ? manifest.author : (manifest.author?.name ?? ""));
const licenseOf = (manifest) =>
  typeof manifest.license === "string" ? manifest.license : (manifest.license?.type ?? manifest.licenses?.map((l) => l.type).join(" OR ") ?? "");

/** name@version → component; the same package used in several places is listed once. */
const components = new Map();

function addPackage(dir, usedIn) {
  const manifest = readJson(join(dir, "package.json"));
  const key = `${manifest.name}@${manifest.version}`;
  const existing = components.get(key);
  if (existing) {
    existing.usedIn.add(usedIn);
    return;
  }
  components.set(key, {
    name: manifest.name,
    version: manifest.version,
    license: licenseOf(manifest),
    source: repositoryOf(manifest),
    author: authorOf(manifest),
    texts: licenseTexts(dir),
    usedIn: new Set([usedIn]),
  });
}

/** Production packages of a lockfile, installed under `root`. */
function productionPackages(root) {
  const lock = readJson(join(root, "package-lock.json"));
  return Object.entries(lock.packages)
    .filter(([path, entry]) => path.startsWith("node_modules/") && !entry.dev && !entry.devOptional && !entry.link)
    .map(([path]) => join(root, path));
}

// Inlined into the bundles.
for (const bundle of ["main", "preload", "renderer"]) {
  let list;
  try {
    list = readJson(join(APP_DIR, "out", bundle, "bundled-packages.json"));
  } catch {
    throw new Error(`out/${bundle}/bundled-packages.json is missing; run \`npm run build\` first`);
  }
  if (list.outside.length) throw new Error(`The ${bundle} bundle inlines files outside the app's packages: ${list.outside.join(", ")}`);
  for (const dir of list.packages) addPackage(join(APP_DIR, dir), `${bundle} bundle`);
}

// Packed into app.asar.
for (const dir of productionPackages(APP_DIR)) addPackage(dir, "app.asar");

// The bundled Agent and its runtime dependencies.
const eagent = readJson(join(REPO_DIR, "package.json"));
components.set(`${eagent.name}@${eagent.version}`, {
  name: eagent.name,
  version: eagent.version,
  license: eagent.license,
  source: repositoryOf(eagent),
  author: "",
  texts: [
    readText(join(REPO_DIR, "LICENSE")).trim(),
    "The packages eagent inlines into its bundle are listed, with their licenses, in eagent/dist/THIRD_PARTY_LICENSES.txt in the app's resources.",
  ],
  usedIn: new Set(["resources/eagent"]),
});
for (const dir of productionPackages(REPO_DIR)) addPackage(dir, "resources/eagent");

// ripgrep: the license files are the same in every release archive of the pinned version.
const ripgrep = readRipgrepPin();
const stage = join(APP_DIR, ".stage", `${process.platform}-${process.arch}`, "ripgrep");
await stageRipgrep(process.platform, process.arch);
components.set(`ripgrep@${ripgrep.version}`, {
  name: "ripgrep",
  version: ripgrep.version,
  license: "MIT OR Unlicense",
  source: "https://github.com/BurntSushi/ripgrep",
  author: "Andrew Gallant",
  texts: licenseTexts(stage).filter((text) => !text.startsWith("This project is dual-licensed")),
  usedIn: new Set(["resources/ripgrep"]),
});

// Electron.
const electron = readJson(join(APP_DIR, "node_modules", "electron", "package.json"));
components.set(`electron@${electron.version}`, {
  name: "electron",
  version: electron.version,
  license: electron.license,
  source: repositoryOf(electron),
  author: "",
  texts: [
    readText(join(APP_DIR, "node_modules", "electron", "LICENSE")).trim(),
    "Electron includes Chromium and other components; their notices are in LICENSES.chromium.html, shipped next to the executable (Windows, Linux) or in Contents/Resources (macOS), together with Electron's license as LICENSE.electron.txt.",
  ],
  usedIn: new Set(["application runtime"]),
});

const problems = [];
const sections = [...components.values()]
  .sort((a, b) => (a.name === b.name ? a.version.localeCompare(b.version) : a.name.localeCompare(b.name)))
  .map((c) => {
    if (!c.license || !allowed(c.license)) problems.push(`${c.name}@${c.version}: license "${c.license}" is not in the allowlist`);
    const texts = c.texts.length
      ? c.texts
      : [`The package ships no license file. Its package.json declares ${c.license}${c.author ? `; author: ${c.author}` : ""}.`];
    const header = [
      `${c.name} ${c.version}`,
      `License: ${c.license}`,
      ...(c.source ? [`Source: ${c.source}`] : []),
      `Used in: ${[...c.usedIn].sort().join(", ")}`,
    ];
    return [...header, "", ...texts].join("\n");
  });
if (problems.length) throw new Error(problems.join("\n"));

const desktop = readJson(join(APP_DIR, "package.json"));
const rule = "-".repeat(72);
const text = `${[
  `Third-party software in ${desktop.productName} ${desktop.version}`,
  "",
  "Generated by apps/desktop/scripts/third-party-licenses.mjs from the packaged app's components.",
  `${components.size} components.`,
  ...sections.flatMap((section) => ["", rule, section]),
].join("\n")}\n`;

if (process.argv.includes("--check")) {
  let committed = "";
  try {
    committed = readText(OUTPUT);
  } catch {}
  if (committed !== text) {
    console.error("THIRD_PARTY_LICENSES.txt is out of date; run `npm run licenses` and commit the result.");
    process.exit(1);
  }
  console.log(`THIRD_PARTY_LICENSES.txt is current (${components.size} components).`);
} else {
  writeFileSync(OUTPUT, text);
  console.log(`Wrote THIRD_PARTY_LICENSES.txt (${components.size} components).`);
}
