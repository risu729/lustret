import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

// The verified release of managed Pateat, which managed/fetch.mjs put there.
export default defineConfig({ plugins: [cloudflare()], publicDir: "release/assets" });
