import { defineConfig } from "@playwright/test";

// Real-browser E2E against the Next.js example (the same app that
// ships to GitHub Pages). The webServer builds the workspace
// packages, builds the example, and serves it on a fixed port.
// First run needs the browser binary: npx playwright install chromium
export default defineConfig({
  testDir: ".",
  timeout: 60_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: {
    baseURL: "http://127.0.0.1:3100",
    trace: "retain-on-failure",
  },
  webServer: {
    command:
      "npm run build && cd examples/nextjs && npm run build && npx next start -p 3100",
    cwd: "..",
    url: "http://127.0.0.1:3100/demos",
    timeout: 300_000,
    reuseExistingServer: !process.env.CI,
  },
});
