// Deploy one built Worker together with its settings: node deploy.mjs runtime|mcp
// Every release sends the settings, so the deployed ones follow the environment
// in the infrastructure repository.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const settings = {
  runtime: ["FILES_HOST", "BLOCKED_HOSTS"],
  mcp: ["MCP_HOST", "FILES_HOST", "ACCESS_ISSUER", "ACCESS_AUDIENCE", "OWNER_SUBJECT"],
};

export function deploy(worker, env, run = cf) {
  if (!Object.hasOwn(settings, worker)) throw new Error("Unknown Worker");
  const names = settings[worker];
  const missing = ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN", ...names].filter(
    (name) => !env[name] || env[name] !== env[name].trim(),
  );
  if (missing.length > 0) throw new Error(`Missing or padded: ${missing.join(", ")}`);
  const directory = mkdtempSync(join(tmpdir(), "lustret-deploy-"));
  try {
    const file = join(directory, "settings.json");
    const values = Object.fromEntries(names.map((name) => [name, env[name]]));
    writeFileSync(file, JSON.stringify(values), { mode: 0o600, flag: "wx" });
    run(worker, file);
  } finally {
    rmSync(directory, { recursive: true });
  }
}

function cf(worker, file) {
  const args = ["deploy", "--prebuilt", "--mode", "production", "--worker", `lustret-${worker}`];
  const { status } = spawnSync("cf", [...args, "--no-provision", "--secrets-file", file], {
    cwd: fileURLToPath(new URL(`../../${worker}`, import.meta.url)),
    stdio: ["ignore", "inherit", "inherit"],
  });
  if (status !== 0) throw new Error(`The release of lustret-${worker} failed`);
}

if (import.meta.main) deploy(process.argv[2], process.env);
