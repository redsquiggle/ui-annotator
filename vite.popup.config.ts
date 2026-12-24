import stylex from "@stylexjs/unplugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export const stylexPlugin = () => stylex({ dev: false, runtimeInjection: false });

/** Popup page, offscreen clipboard page, and service worker. The content script is a classic script: vite.content.config.ts. */
export default defineConfig({
  plugins: [stylexPlugin(), react()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "chrome129",
    modulePreload: false,
    rolldownOptions: {
      input: {
        popup: "src/popup/popup.html",
        offscreen: "src/offscreen/offscreen.html",
        background: "src/background/background.ts",
      },
      output: { entryFileNames: "[name].js", chunkFileNames: "chunks/[name]-[hash].js" },
    },
  },
});
