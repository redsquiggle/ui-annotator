import { readFile, rm, writeFile } from "node:fs/promises";

import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

import { stylexPlugin } from "./vite.popup.config.ts";

const placeholder = /(["'`])__UI_ANNOTATOR_CSS__\1/;

// The overlay renders in a closed shadow root, so its CSS ships inside the script. StyleX
// appends its rules while writing the bundle, so this runs once everything is on disk.
const inlineCss = (): Plugin => ({
  name: "ui-annotator:inline-css",
  async closeBundle() {
    const [css, script] = await Promise.all([readFile("dist/content.css", "utf8"), readFile("dist/content.js", "utf8")]);
    if (!placeholder.test(script) || !css.includes("{")) throw new Error("Could not inline the overlay CSS into content.js");
    await writeFile("dist/content.js", script.replace(placeholder, JSON.stringify(css)));
    await rm("dist/content.css");
  },
});

export default defineConfig({
  plugins: [stylexPlugin(), react(), inlineCss()],
  publicDir: false,
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  build: {
    outDir: "dist",
    emptyOutDir: false,
    target: "chrome129",
    lib: {
      entry: "src/content/content.tsx",
      formats: ["iife"],
      name: "uiAnnotator",
      fileName: () => "content.js",
      cssFileName: "content",
    },
  },
});
