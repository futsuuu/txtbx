import cloudflare from "@cloudflare/oxlint-config/vite-plus";
import { defineConfig } from "vite-plus";

export default defineConfig({
  fmt: {},
  lint: {
    extends: [cloudflare],
    env: cloudflare.env,
    ignorePatterns: [...cloudflare.ignorePatterns, "**/worker-configuration.d.ts"],
    options: { typeCheck: true },
    jsPlugins: [{ name: "vite-plus", specifier: "vite-plus/oxlint-plugin" }],
    rules: {
      "no-console": ["error", { allow: ["error"] }],
      "react/jsx-no-target-blank": "off",
      "typescript/no-non-null-assertion": "off",
      "vite-plus/prefer-vite-plus-imports": "error",
      "import/consistent-type-specifier-style": "off",
      "quality/no-conditional-empty-object-spread": "off",
    },
    overrides: [
      { files: ["**/*.svelte", "**/*.svelte.ts", "**/*.svelte.js"], env: { svelte: true } },
      { files: ["**/*.vue"], env: { vue: true } },
      {
        files: ["apps/web/**/*.tsx"],
        rules: {
          "react/no-unknown-property": "off",
          "react/immutability": "off",
          "react-hooks/rules-of-hooks": "off",
        },
      },
    ],
  },
  run: {
    cache: true,
    tasks: {
      // Interactive commands need the caller's environment and must not be replayed.
      dev: { command: "vp run --no-cache @txtbx/web#dev", cache: false },
      txtbx: { command: "node apps/cli/src/main.ts", cache: false },
    },
  },
});
