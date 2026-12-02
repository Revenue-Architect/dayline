import { defineConfig, devices } from "@playwright/test";

/**
 * UI checks against the design-system gallery (ui.html on the Vite dev server). Uses the installed
 * Google Chrome, so no browser download. Run: `pnpm --filter @dayline/web test:ui`.
 */
const launchOptions = process.platform === "linux" ? { chromiumSandbox: false } : undefined;

export default defineConfig({
  testDir: "tests",
  timeout: 30_000,
  // A full run puts eight workers on one dev server: the heaviest screens (generated UI, the editor, the calendar)
  // can take longer than the default 5 s to settle, which failed tests that pass alone. 10 s still fails fast.
  expect: { timeout: 10_000 },
  // On the 2-core CI runner, quick-add, search and chat-layout time out under load and pass alone (CI runs since
  // 2026-12-01); a retry tells that apart from a real failure, which fails every time.
  retries: process.env.CI ? 2 : 0,
  // Service workers would let requests bypass the in-memory API stub; the one test that checks the worker allows it.
  // VISUAL=1 keeps a screenshot of every test's final screen (test-results/<test>/), for a visual review.
  use: { baseURL: "http://127.0.0.1:5173", channel: "chrome", serviceWorkers: "block", launchOptions, screenshot: process.env.VISUAL ? "on" : "off" },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"], channel: "chrome", launchOptions } },
    { name: "phone", use: { ...devices["Pixel 7"], channel: "chrome", launchOptions } },
  ],
  webServer: { command: "npx vite --host 127.0.0.1 --port 5173 --strictPort", url: "http://127.0.0.1:5173/ui.html", reuseExistingServer: !process.env.CI },
});
