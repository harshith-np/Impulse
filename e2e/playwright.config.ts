import { defineConfig, devices } from "@playwright/test";

// Runs against an already-running deployment — by default the throwaway stack from
// deploy/compose.e2e.yml (npm run e2e:up). Point E2E_BASE_URL / E2E_MAILPIT_URL elsewhere to
// smoke-test another environment; every test creates its own accounts and organisations.
export default defineConfig({
  testDir: "./tests",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : [["list"]],
  use: {
    baseURL: process.env.E2E_BASE_URL || "http://localhost:3190",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
