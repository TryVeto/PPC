import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: ".",
  testMatch: "session-tabs.spec.ts",
  timeout: 60_000,
  workers: 1,
  use: {
    browserName: "chromium",
    serviceWorkers: "block",
    trace: "retain-on-failure",
    launchOptions: { executablePath: process.env.SESSION_TABS_CHROMIUM },
  },
  reporter: "list",
});
