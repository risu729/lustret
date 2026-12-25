import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [cloudflare(), tailwindcss()],
  oxc: { jsx: { runtime: "automatic" } },
  // The files of Selkies' page, which desk-files.mjs put there.
  publicDir: "release/assets",
  environments: {
    // The owner's pages become static assets, with the licenses of what they contain.
    client: {
      build: {
        license: { fileName: "assets/licenses.md" },
        rolldownOptions: { input: "page/index.html" },
      },
    },
  },
});
