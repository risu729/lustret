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

// The commit that a complete release left behind: both Workers run it and both
// hosts answer. cf activates a version before it attaches the hosts, so the
// version alone does not show that. null asks for a new release.
export async function released(env, request = fetch) {
  check(env, ["MCP_HOST", "FILES_HOST"]);
  const read = async (path) => {
    const root = `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}`;
    const answer = await request(`${root}/workers/scripts/${path}`, {
      headers: { Authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}` },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (answer.status === 404) return null;
    // The body can name the account. Keep it out of the log.
    if (!answer.ok) throw new Error(`Cloudflare answered ${answer.status} about the last release`);
    return (await answer.json()).result;
  };
  const running = async (worker) => {
    const active = (await read(`${worker}/deployments`))?.deployments[0];
    if (!active) return null;
    const version = await read(`${worker}/versions/${active.versions[0].version_id}`);
    return version?.annotations?.["workers/message"];
  };
  const answers = async (host) => {
    try {
      const answer = await request(`https://${host}/`, {
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
      });
      await answer.body?.cancel();
      return answer.status < 500;
    } catch {
      return false;
    }
  };
  const [commit, other] = await Promise.all(["lustret-mcp", "lustret-runtime"].map(running));
  if (commit !== other || !/^[0-9a-f]{40}$/u.test(commit)) return null;
  const attached = await Promise.all([env.MCP_HOST, env.FILES_HOST].map(answers));
  return attached.every(Boolean) ? commit : null;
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
