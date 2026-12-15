import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  root: "client",
  base: "./",
  plugins: [react()],
  build: { outDir: "../dist", emptyOutDir: true },
  server: {
    // `npm run dev` runs the sync server on 8787; proxy the socket to it
    proxy: { "/ws": { target: "ws://localhost:8787", ws: true } },
  },
});
