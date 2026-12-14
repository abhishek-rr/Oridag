import { defineConfig } from "vite";

// JSX is compiled by Vite's built-in esbuild; no Babel plugin needed.
// In dev, the API is proxied to the daemon's Unix socket.
const socket = process.env.ORIDAG_SOCKET ?? `${process.env.ORIDAG_HOME ?? `${process.env.HOME}/.oridag`}/oridagd.sock`;
export default defineConfig({
  base: "./",
  esbuild: { jsx: "automatic" },
  build: { outDir: "dist", emptyOutDir: true, chunkSizeWarningLimit: 1500 },
  server: { proxy: { "/v1": { target: { socketPath: socket } as never, changeOrigin: false } } },
});
