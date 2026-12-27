import { defineConfig } from "vite-plus";

export default defineConfig({
  pack: {
    entry: ["src/index.ts"],
    platform: "node",
    deps: {
      resolveDepSubpath: true,
    },
    dts: {
      generator: "tsrs",
    },
  },
});
