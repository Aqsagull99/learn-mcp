// Builds ONE widget into ONE self-contained HTML file (its JS and CSS inlined).
// The host renders a widget in a sandboxed iframe whose CSP blocks scripts from
// anywhere else, so nothing may be loaded from a separate file or a CDN.
// scripts/build-widgets.mjs runs this once per widget folder, setting WIDGET,
// because vite-plugin-singlefile can inline only one entry per build.
import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

const widget = process.env.WIDGET;
if (!widget) throw new Error("Set WIDGET to a folder in widgets/, for example WIDGET=orders-table. Use npm run build:widgets.");

export default defineConfig({
  root: resolve(import.meta.dirname, widget),
  plugins: [react(), viteSingleFile()],
  build: {
    outDir: resolve(import.meta.dirname, "../dist/widgets", widget),
    emptyOutDir: true,
    // Small but still readable in the browser's devtools while learning.
    minify: true,
    sourcemap: false,
    // Everything goes into the one HTML file, so there are no assets to split.
    assetsInlineLimit: Number.MAX_SAFE_INTEGER,
  },
  logLevel: "warn",
});
