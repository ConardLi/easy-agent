import { relative, resolve, sep } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "electron-vite";
import type { Plugin } from "vite";

const APP_DIR = resolve(import.meta.dirname);

/**
 * Writes `bundled-packages.json` next to each bundle: the folders of the npm
 * packages whose code or styles the bundle inlines, which
 * `scripts/third-party-licenses.mjs` turns into the license list.
 */
function bundledPackages(): Plugin {
  let root = APP_DIR;
  return {
    name: "easy-agent:bundled-packages",
    configResolved(config) {
      root = config.root;
    },
    generateBundle(_options, bundle) {
      const ids = new Set<string>();
      for (const output of Object.values(bundle)) {
        // Assets such as fonts that a stylesheet referenced keep the files they were copied from.
        if (output.type === "asset") for (const file of output.originalFileNames) ids.add(resolve(root, file));
        else for (const [id, module] of Object.entries(output.modules)) if (module.renderedLength > 0) ids.add(id);
      }
      // Styles are extracted into CSS assets, so their modules render no JavaScript.
      for (const id of this.getModuleIds()) if (/\.css(?:\?|$)/.test(id)) ids.add(id);

      const packages = new Set<string>();
      const outside = new Set<string>();
      for (const id of ids) {
        const file = id.replace(/^\0/, "").split("?")[0]!;
        if (!file.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(file)) continue;
        const path = relative(APP_DIR, file).split(sep).join("/");
        const match = [...path.matchAll(/(?:^|\/)node_modules\/(?:@[^/]+\/)?[^/]+/g)].at(-1);
        if (match) packages.add(path.slice(0, match.index + match[0].length).replace(/^\//, ""));
        else if (path.startsWith("..")) outside.add(path);
      }
      const source = `${JSON.stringify({ packages: [...packages].sort(), outside: [...outside].sort() }, null, 2)}\n`;
      this.emitFile({ type: "asset", fileName: "bundled-packages.json", source });
    },
  };
}

export default defineConfig({
  main: { plugins: [bundledPackages()] },
  preload: {
    plugins: [bundledPackages()],
    build: {
      // Sandboxed preload scripts cannot be ES modules.
      rollupOptions: { output: { format: "cjs", entryFileNames: "[name].cjs" } },
    },
  },
  renderer: {
    plugins: [react(), tailwindcss(), bundledPackages()],
  },
});
