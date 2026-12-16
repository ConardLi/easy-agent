/**
 * Built as `dist/sdk-experimental.js`, the `eagent/sdk/experimental` entry.
 * The build resolves `./sdkEntry.js` to the `eagent/sdk` bundle (`./sdk.js`)
 * instead of bundling it again, so both entries share one module instance
 * (the runtime, its registries, and its settings cache) and export the same
 * function objects. Its declarations come from `experimental.ts`, which
 * lists the same names.
 */

export {
  createTraceReader,
  defineCompactionStrategy,
  defineContextSource,
  defineHarness,
  defineHook,
  definePermissionStep,
  definePromptSection,
  defineTool,
  deleteHarness,
  exportHarness,
  importHarness,
  listHarnesses,
  loadHarnessPackage,
  previewHarnessImport,
  readHarness,
  renameHarness,
  setProjectHarness,
  writeHarness,
  writeHarnessPrompt,
} from "./sdkEntry.js";
