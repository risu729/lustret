// Deploy one built Worker together with its settings: node deploy.mjs runtime|mcp
// Every release sends the settings, so the deployed ones follow the environment
// in the infrastructure repository. node deploy.mjs released prints the commit
// of the last complete release and the digest of what it brought (contents.sh).
// node deploy.mjs image prints the browser image that runs, after the commit of
// its own release.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const settings = {
  runtime: ["FILES_HOST", "CLOUDFLARE_ACCOUNT_ID", "MCP_WORKER_ID", "OBJECTS_KEY"],
  mcp: ["MCP_HOST", "FILES_HOST", "ACCESS_ISSUER", "ACCESS_AUDIENCE", "OWNER_SUBJECT"],
};

const isId = (text) => /^[0-9a-f]{32}$/u.test(text);
const isCommit = (text) => /^[0-9a-f]{40}$/u.test(text);
const isDigest = (text) => /^[0-9a-f]{64}$/u.test(text);
const imageReference = /^registry\.cloudflare\.com\/[0-9a-f]{32}\/[\w./-]+@sha256:[0-9a-f]{64}$/u;

function check(env, names) {
  const missing = ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN", ...names].filter(
    (name) => !env[name] || env[name] !== env[name].trim(),
  );
  if (missing.length > 0) throw new Error(`Missing or padded: ${missing.join(", ")}`);
  // It becomes a part of the addresses below.
  if (!isId(env.CLOUDFLARE_ACCOUNT_ID)) throw new Error("CLOUDFLARE_ACCOUNT_ID is not an ID");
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
  const { success, result } = await answer.json();
  if (success !== true) throw new Error(`Cloudflare gave no result about ${subject}`);
  return result;
}

// The IDs that Cloudflare gave both Workers.
export async function workerIds(env, request = fetch) {
  const id = async (worker) => {
    const found = (await read(env, `workers/${worker}`, `the ID of ${worker}`, request))?.id;
    if (!isId(found)) throw new Error(`No ID for ${worker}`);
    return found;
  };
  const [mcp, runtime] = await Promise.all(["lustret-mcp", "lustret-runtime"].map(id));
  return { mcp, runtime };
}

// What the private Worker needs besides the settings: the ID of the public one, whose
// token names it, and a new key for the calls to its own objects.
export const ownValues = ({ mcp }) => ({
  MCP_WORKER_ID: mcp,
  OBJECTS_KEY: randomBytes(32).toString("hex"),
});

// The version of a Worker that runs, or null. A release puts one version in place of
// the other. If somebody has split the requests between two, neither counts.
async function running(env, worker, request) {
  const ask = (path) => read(env, `scripts/${worker}/${path}`, "the last release", request);
  const [active, ...others] = (await ask("deployments"))?.deployments?.[0]?.versions ?? [];
  return active && others.length === 0 ? ask(`versions/${active.version_id}`) : null;
}

// The commit and the digest that a complete release left behind on both Workers.
// null asks for a new release.
export async function released(env, request = fetch) {
  const [release, other] = await Promise.all(
    ["lustret-mcp", "lustret-runtime"].map(async (worker) => {
      const { annotations } = (await running(env, worker, request)) ?? {};
      return [annotations?.["workers/message"], annotations?.["workers/tag"]];
    }),
  );
  const [commit, digest] = release;
  const complete = commit === other[0] && digest === other[1];
  return complete && isCommit(commit) && isDigest(digest) ? `${commit} ${digest}` : null;
}

// The browser image of the private Worker that runs, as cf names it in a
// configuration, and the commit it was released from. The public Worker may have
// failed to follow. null asks for a new image.
export async function currentImage(env, request = fetch) {
  const version = await running(env, "lustret-runtime", request);
  const containers = version?.resources?.script_runtime?.containers ?? [];
  const image = containers.find(({ class_name: name }) => name === "Task")?.images?.browser;
  const commit = version?.annotations?.["workers/message"];
  return isCommit(commit) && imageReference.test(image) ? `${commit} ${image}` : null;
}

export function deploy(worker, env, run = cf) {
  if (!Object.hasOwn(settings, worker)) throw new Error("Unknown Worker");
  const names = settings[worker];
  check(env, [...names, "GITHUB_SHA", "CONTENTS"]);
  const directory = mkdtempSync(join(tmpdir(), "lustret-deploy-"));
  try {
    const file = join(directory, "settings.json");
    const values = Object.fromEntries(names.map((name) => [name, env[name]]));
    writeFileSync(file, JSON.stringify(values), { mode: 0o600, flag: "wx" });
    run(worker, file, env.GITHUB_SHA, env.CONTENTS);
  } finally {
    rmSync(directory, { recursive: true });
  }
}

function cf(worker, file, commit, digest) {
  const args = ["deploy", "--prebuilt", "--mode", "production", "--worker", `lustret-${worker}`];
  args.push("--no-provision", "--message", commit, "--tag", digest, "--secrets-file", file);
  // Objects of two versions cannot always talk to each other. By default an active
  // one keeps the old code for up to five minutes.
  if (worker === "runtime") args.push("--durable-objects-code-update-mode", "immediate");
  const { status, signal, error } = spawnSync("cf", args, {
    cwd: fileURLToPath(new URL(`../../${worker}`, import.meta.url)),
    stdio: ["ignore", "inherit", "inherit"],
  });
  const reason = error?.code ?? signal ?? `exit ${status}`;
  if (status !== 0) throw new Error(`The release of lustret-${worker} failed (${reason})`);
}

if (import.meta.main) {
  const [, , worker] = process.argv;
  if (worker === "released") console.log((await released(process.env)) ?? "");
  else if (worker === "image") console.log((await currentImage(process.env)) ?? "");
  else {
    const ids = await workerIds(process.env);
    const own = ownValues(ids);
    // cf prints the ID of a Worker that has a token binding.
    for (const value of [...Object.values(ids), own.OBJECTS_KEY])
      console.log(`::add-mask::${value}`);
    deploy(worker, { ...process.env, ...own });
  }
}
