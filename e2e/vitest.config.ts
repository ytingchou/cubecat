import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

/**
 * Integration-test config, deliberately separate from the root
 * vitest.config.ts: `npm test` stays node-only and fast, while
 * `npm run test:e2e` renders the real React components in jsdom.
 *
 * @cubecat/core is aliased to source (not dist) so these tests exercise
 * the same code the unit tests do, with no build step required.
 */
export default defineConfig({
  root: fileURLToPath(new URL("..", import.meta.url)),
  esbuild: { jsx: "automatic" },
  resolve: {
    alias: [
      {
        find: /^@cubecat\/core$/,
        replacement: fileURLToPath(
          new URL("../packages/core/src/index.ts", import.meta.url),
        ),
      },
    ],
  },
  test: {
    environment: "jsdom",
    include: ["e2e/**/*.test.{ts,tsx}"],
  },
});
