import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

/**
 * The MCP Apps widget (ADR-042), built on its own after the app: relative asset URLs, because the server
 * serves this page as a `ui://` resource with its asset URLs pointed at DAYLINE_PUBLIC_URL/widget/.
 */
export default defineConfig({
  plugins: [react(), tailwindcss()],
  base: "./",
  build: { outDir: "dist/widget", emptyOutDir: true, rollupOptions: { input: "widget.html" } },
});
