// Deploy one built Worker together with its settings: node deploy.mjs runtime|mcp
// Every release sends the settings, so the deployed ones follow the environment
// in the infrastructure repository. node deploy.mjs released prints the commit
// of the last complete release.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const settings = {
  runtime: ["FILES_HOST", "BLOCKED_HOSTS"],
  mcp: ["MCP_HOST", "FILES_HOST", "ACCESS_ISSUER", "ACCESS_AUDIENCE", "OWNER_SUBJECT"],
};

function check(env, names) {
  const missing = ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN", ...names].filter(
    (name) => !env[name] || env[name] !== env[name].trim(),
  );
  if (missing.length > 0) throw new Error(`Missing or padded: ${missing.join(", ")}`);
}

// The public Worker comes last in a release, so its message names a commit that
// both Workers run. null means that no release has finished.
export async function released(env, request = fetch) {
  check(env, []);
  const read = async (path) => {
    const root = `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}`;
    const answer = await request(`${root}/workers/scripts/lustret-mcp/${path}`, {
      headers: { Authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}` },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    // The body can name the account. Keep it out of the log.
    if (!answer.ok) throw new Error(`Cloudflare answered ${answer.status} about the last release`);
    return (await answer.json()).result;
  };
  const { deployments } = await read("deployments");
  if (!deployments.length) return null;
  const { annotations } = await read(`versions/${deployments[0].versions[0].version_id}`);
  const commit = annotations?.["workers/message"];
  return /^[0-9a-f]{40}$/u.test(commit) ? commit : null;
}

export function deploy(worker, env, run = cf) {
  if (!Object.hasOwn(settings, worker)) throw new Error("Unknown Worker");
  const names = settings[worker];
  check(env, [...names, "GITHUB_SHA"]);
  const directory = mkdtempSync(join(tmpdir(), "lustret-deploy-"));
  try {
    const file = join(directory, "settings.json");
    const values = Object.fromEntries(names.map((name) => [name, env[name]]));
    writeFileSync(file, JSON.stringify(values), { mode: 0o600, flag: "wx" });
    run(worker, file, env.GITHUB_SHA);
  } finally {
    rmSync(directory, { recursive: true });
  }
}

function cf(worker, file, commit) {
  const args = ["deploy", "--prebuilt", "--mode", "production", "--worker", `lustret-${worker}`];
  args.push("--no-provision", "--message", commit, "--secrets-file", file);
  const { status } = spawnSync("cf", args, {
    cwd: fileURLToPath(new URL(`../../${worker}`, import.meta.url)),
    stdio: ["ignore", "inherit", "inherit"],
  });
  if (status !== 0) throw new Error(`The release of lustret-${worker} failed`);
}

if (import.meta.main) {
  const [, , worker] = process.argv;
  if (worker === "released") console.log((await released(process.env)) ?? "");
  else deploy(worker, process.env);
}
