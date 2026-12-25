import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

// The files of Selkies' page, which desk-files.mjs put there.
export default defineConfig({ plugins: [cloudflare()], publicDir: "release/assets" });
