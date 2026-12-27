import { defineConfig } from "vite-plus";

export default defineConfig({
  pack: {
    entry: ["src/main.ts"],
    platform: "node",
    deps: {
      resolveDepSubpath: true,
    },
    dts: false,
  },
});
