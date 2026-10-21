import { defineConfig } from "vite";

// Standard Tauri v2 + Vite wiring. `TAURI_DEV_HOST` is set by the Tauri CLI
// when developing against a remote device; otherwise we bind localhost only.
const host = process.env.TAURI_DEV_HOST;

export default defineConfig({
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host ? { protocol: "ws", host, port: 1421 } : undefined,
    // Don't let Vite's watcher churn on Rust build output.
    watch: { ignored: ["**/src-tauri/**", "**/mcp/**"] },
  },
  build: {
    // WebKitGTK / WKWebView are the only runtimes we target.
    target: ["es2022", "safari15"],
    minify: !process.env.TAURI_ENV_DEBUG,
    sourcemap: Boolean(process.env.TAURI_ENV_DEBUG),
  },
});
