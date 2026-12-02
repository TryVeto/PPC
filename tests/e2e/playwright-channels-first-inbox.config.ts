import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: ".",
  testMatch: "channels-first-inbox.spec.ts",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  workers: 1,
  projects: [{
    name: "chromium",
    use: {
      browserName: "chromium",
      screenshot: "only-on-failure",
      // This fixture runs without a local HTTP server and also supports
      // macOS sandboxes that cannot register Chromium's child Mach ports.
      launchOptions: process.platform === "darwin"
        ? { args: ["--single-process", "--in-process-gpu", "--disable-gpu"] }
        : undefined,
    },
  }],
  reporter: [["list"], ["html", { open: "never" }]],
});
