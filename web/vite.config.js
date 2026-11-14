import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// In dev, /api is proxied to the BFF so the bridge can use same-origin relative URLs.
// Set VITE_BFF_URL only when the BFF lives on a different origin in production.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      "/api": { target: process.env.BFF_PROXY_TARGET || "http://localhost:3001", changeOrigin: true },
    },
  },
  build: {
    chunkSizeWarningLimit: 4000,
  },
});
