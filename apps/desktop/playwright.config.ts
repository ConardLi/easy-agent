import { defineConfig } from "@playwright/test";

export default defineConfig({
  // Every Electron test starts its own app; run them one at a time.
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: [["list"]],
  projects: [
    { name: "unit", testDir: "tests/unit" },
    { name: "e2e", testDir: "tests/e2e" },
    { name: "visual", testDir: "tests/visual", testMatch: /\.spec\.ts$/ },
    // The packaged app (npm run test:packaged): builds it with electron-builder --dir, then runs it. A failed start is not retried.
    { name: "packaged", testDir: "tests/packaged", timeout: 15 * 60_000, retries: 0 },
  ],
});
