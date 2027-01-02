import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [cloudflare(), tailwindcss()],
  oxc: { jsx: { runtime: "automatic" } },
  // The verified release of managed Pateat (managed/fetch.mjs) and the files of
  // Selkies' page (mcp/desk-files.mjs).
  publicDir: "release/assets",
  environments: {
    // The owner's pages become static assets, with the licenses of what they contain.
    client: {
      build: {
        license: { fileName: "assets/licenses.md" },
        rolldownOptions: { input: "mcp/page/index.html" },
      },
    },
  },
});
