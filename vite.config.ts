import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
// @ts-expect-error plain module
import { api } from "./server/api.mjs";

// `vite build --mode artifact` builds the canvas as a Claude artifact (dist-artifact/): files
// found by relative path, the line Claude searches by, and the desktop permission it asks for.
const artifact = (): Plugin => ({
  name: "rounds-artifact",
  transformIndexHtml: (html) =>
    html.replace(
      "</title>",
      `</title>
    <meta name="claude:search" content="Rounds is a calm canvas of everything your Claude sessions made: screens, pages and changes, laid out by project and day. You pan and zoom across the work, switch between ideas and answer the questions sessions left for you. It installs as a desktop app and reads the sessions on this Mac." />
    <script type="application/json" id="claude-artifacts-manifest">{"permissions": ["full-access"]}</script>`,
    ),
});

export default defineConfig(({ mode }) => ({
  plugins: [react(), tailwindcss(), api(), ...(mode === "artifact" ? [artifact()] : [])],
  ...(mode === "artifact" ? { base: "./", build: { outDir: "dist-artifact" } } : {}),
  server: { watch: { ignored: ["**/.workbench/**", "**/.rounds/**"] } },
}));
