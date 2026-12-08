import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// In dev, proxy the API to the daemon's Unix socket.
const socket = process.env.ORIDAG_SOCKET ?? `${process.env.HOME}/.local/share/oridag/oridagd.sock`;
export default defineConfig({
  plugins: [react()],
  base: "./",
  build: { outDir: "dist", emptyOutDir: true, chunkSizeWarningLimit: 1500 },
  server: { proxy: { "/v1": { target: { socketPath: socket } as never, changeOrigin: false } } },
});
