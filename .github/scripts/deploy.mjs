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
  runtime: [
    "FILES_HOST",
    "BLOCKED_HOSTS",
    "CLOUDFLARE_ACCOUNT_ID",
    "MCP_WORKER_ID",
    "RUNTIME_WORKER_ID",
  ],
  mcp: ["MCP_HOST", "FILES_HOST", "ACCESS_ISSUER", "ACCESS_AUDIENCE", "OWNER_SUBJECT"],
};

function check(env, names) {
  const missing = ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN", ...names].filter(
    (name) => !env[name] || env[name] !== env[name].trim(),
  );
  if (missing.length > 0) throw new Error(`Missing or padded: ${missing.join(", ")}`);
}

// What Cloudflare knows about a Worker, or null.
async function read(env, path, subject, request) {
  check(env, []);
  const root = `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}`;
  const answer = await request(`${root}/workers/${path}`, {
    headers: { Authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}` },
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (answer.status === 404) return null;
  // The body can name the account. Keep it out of the log.
  if (!answer.ok) throw new Error(`Cloudflare answered ${answer.status} about ${subject}`);
  return (await answer.json()).result;
}

// The IDs that Cloudflare gave both Workers. Their tokens name them.
export async function workerIds(env, request = fetch) {
  const id = async (worker) => {
    const found = (await read(env, `workers/${worker}`, `the ID of ${worker}`, request))?.id;
    if (!/^[0-9a-f]{32}$/u.test(found)) throw new Error(`No ID for ${worker}`);
    return found;
  };
  const [MCP_WORKER_ID, RUNTIME_WORKER_ID] = await Promise.all(
    ["lustret-mcp", "lustret-runtime"].map(id),
  );
  return { MCP_WORKER_ID, RUNTIME_WORKER_ID };
}

// The commit that a complete release left behind, which both Workers run. null
// asks for a new release.
export async function released(env, request = fetch) {
  const running = async (worker) => {
    const ask = (path) => read(env, `scripts/${worker}/${path}`, "the last release", request);
    const active = (await ask("deployments"))?.deployments[0];
    if (!active) return null;
    const version = await ask(`versions/${active.versions[0].version_id}`);
    return version?.annotations?.["workers/message"];
  };
  const [commit, other] = await Promise.all(["lustret-mcp", "lustret-runtime"].map(running));
  return commit === other && /^[0-9a-f]{40}$/u.test(commit) ? commit : null;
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
  // Objects of two versions cannot always talk to each other. By default an active
  // one keeps the old code for up to five minutes.
  if (worker === "runtime") args.push("--durable-objects-code-update-mode", "immediate");
  const { status } = spawnSync("cf", args, {
    cwd: fileURLToPath(new URL(`../../${worker}`, import.meta.url)),
    stdio: ["ignore", "inherit", "inherit"],
  });
  if (status !== 0) throw new Error(`The release of lustret-${worker} failed`);
}

if (import.meta.main) {
  const [, , worker] = process.argv;
  if (worker === "released") console.log((await released(process.env)) ?? "");
  else {
    const ids = await workerIds(process.env);
    // cf prints the ID of a Worker that has a token binding.
    for (const id of Object.values(ids)) console.log(`::add-mask::${id}`);
    deploy(worker, { ...process.env, ...ids });
  }
}
