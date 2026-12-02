import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const api = process.env.DAYLINE_API ?? "http://127.0.0.1:4400";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    // DAYLINE_API points the dev server at another local API (a second copy beside the smoke test).
    proxy: { "/api": { target: api, changeOrigin: false }, "/mcp": api, "/healthz": api },
    // Compile the entries and the lazy editor and generated-UI chunks as the server starts, so the first pages
    // a test run (or a person) opens don't each wait on a cold compile (the desktop cold-start test failures).
    warmup: { clientFiles: ["./src/main.tsx", "./src/gallery/main.tsx", "./src/widget/main.tsx", "./src/components/BlockEditor.tsx", "./src/genui/Render.tsx"] },
  },
});
