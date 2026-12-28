import { join } from "node:path";
import { fileURLToPath } from "node:url";
import solid from "@solidjs/vite-plugin";
import { devDaemon } from "@txtbx/cli/dev";
import { defineConfig } from "vite-plus";
import { playwright } from "vite-plus/test/browser-playwright";

const repo = fileURLToPath(new URL("../../", import.meta.url));

export default defineConfig({
  plugins: [solid(), devDaemon(["--cwd", repo, "--db", join(repo, ".txtbx", "dev.sqlite")])],
  test: {
    projects: [
      { extends: true, test: { name: "unit", environment: "node", include: ["src/**/*.test.ts"] } },
      {
        extends: true,
        test: {
          name: "components",
          environment: "happy-dom",
          include: ["src/**/*.test.tsx"],
          environmentOptions: {
            happyDOM: { settings: { device: { prefersReducedMotion: "reduce" } } },
          },
        },
      },
      {
        extends: true,
        test: {
          name: "browser",
          include: ["tests/**/*.browser.test.tsx"],
          globalSetup: "./tests/browser-fixture.ts",
          testTimeout: 15_000,
          browser: {
            enabled: true,
            headless: true,
            provider: playwright({ launchOptions: { executablePath: process.env.CHROME_BIN } }),
            instances: [{ browser: "chromium", name: "browser" }],
          },
        },
      },
    ],
  },
  server: {
    host: "127.0.0.1",
    cors: false,
    proxy: {
      "^/api/": {
        target: "http://127.0.0.1:7337",
        // The daemon compares browser Origin with the original UI authority.
        changeOrigin: false,
        rewrite: (path) => path.slice("/api".length),
        configure(proxy) {
          proxy.on("proxyRes", (upstream, _request, response) => {
            // An interrupted daemon stream must also close at the browser end.
            upstream.once("close", () => {
              if (!upstream.complete) {
                response.destroy();
              }
            });
          });
        },
      },
    },
  },
});
