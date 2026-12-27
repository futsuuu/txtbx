import solid from "@solidjs/vite-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig({
  plugins: [solid()],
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
