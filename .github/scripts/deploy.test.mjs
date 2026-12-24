import assert from "node:assert/strict";
import { closeSync, existsSync, fstatSync, openSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { deploy, released } from "./deploy.mjs";

const env = {
  CLOUDFLARE_ACCOUNT_ID: "synthetic-account",
  CLOUDFLARE_API_TOKEN: "synthetic-token",
  GITHUB_SHA: "0123456789abcdef0123456789abcdef01234567",
  MCP_HOST: "mcp.example.test",
  FILES_HOST: "files.example.test",
  ACCESS_ISSUER: "https://owner-test.cloudflareaccess.com",
  ACCESS_AUDIENCE: "test-app",
  OWNER_SUBJECT: "test-user",
  BLOCKED_HOSTS: "own.example.com other.example.com",
};

function sent(worker, values = env) {
  let result;
  let path;
  deploy(worker, values, (name, file, commit) => {
    path = file;
    assert.equal(name, worker);
    assert.equal(commit, env.GITHUB_SHA);
    const opened = openSync(file);
    assert.equal(fstatSync(opened).mode & 0o777, 0o600);
    result = JSON.parse(readFileSync(opened, "utf8"));
    closeSync(opened);
  });
  assert.equal(existsSync(path), false);
  return result;
}

for (const name of ["mcp", "runtime"]) {
  test(`the release of ${name} sends each secret of its configuration`, () => {
    const config = new URL(`../../${name}/cloudflare.config.ts`, import.meta.url);
    const secrets = [...readFileSync(config, "utf8").matchAll(/(\w+): bindings\.secret\(\)/gu)];
    assert.deepEqual(
      sent(name),
      Object.fromEntries(secrets.map(([, secret]) => [secret, env[secret]])),
    );
  });
}

test("a missing or padded setting stops the release before cf runs", () => {
  for (const value of [undefined, "", " files.example.test", "files.example.test\n"])
    assert.throws(
      () => deploy("runtime", { ...env, FILES_HOST: value }, assert.fail),
      /^Error: Missing or padded: FILES_HOST$/u,
    );
  assert.throws(() => deploy("other", env, assert.fail), /Unknown Worker/u);
});

test("the settings are removed after a failed release", () => {
  let path;
  const failure = new Error("failed");
  assert.throws(
    () =>
      deploy("mcp", env, (_, file) => {
        path = file;
        throw failure;
      }),
    failure,
  );
  assert.equal(existsSync(path), false);
});

// Cloudflare with these messages on the active versions, and the hosts that answer.
function cloudflare(messages, hosts = [env.MCP_HOST, env.FILES_HOST]) {
  return (url, { headers }) => {
    const { host, pathname } = new URL(url);
    if (host !== "api.cloudflare.com") {
      assert.equal(headers, undefined);
      if (!hosts.includes(host)) throw new TypeError("fetch failed");
      return new Response(null, { status: host === env.MCP_HOST ? 302 : 404 });
    }
    assert.equal(headers.Authorization, `Bearer ${env.CLOUDFLARE_API_TOKEN}`);
    const [worker, kind, id] = pathname.split("/scripts/lustret-")[1].split("/");
    if (!(worker in messages)) return new Response("synthetic-account", { status: 404 });
    const newest = { versions: [{ version_id: "newest", percentage: 100 }] };
    const older = { versions: [{ version_id: "older", percentage: 100 }] };
    if (kind === "deployments") return Response.json({ result: { deployments: [newest, older] } });
    assert.equal(id, "newest");
    const annotations = { "workers/message": messages[worker] };
    return Response.json({ result: { id, annotations } });
  };
}

const commit = env.GITHUB_SHA;
const earlier = commit.replace("0", "f");

test("a complete release is the commit that both Workers name", async () => {
  assert.equal(await released(env, cloudflare({ runtime: commit, mcp: commit })), commit);
});

for (const [name, messages, hosts] of [
  ["only the private Worker was released", { runtime: commit, mcp: earlier }],
  ["the public Worker has no version", { runtime: commit }],
  ["no Worker has a version", {}],
  ["somebody released by hand", { runtime: "by hand", mcp: "by hand" }],
  ["a host was not attached", { runtime: commit, mcp: commit }, [env.MCP_HOST]],
])
  test(`a release is not complete when ${name}`, async () => {
    assert.equal(await released(env, cloudflare(messages, hosts)), null);
  });

const refuse = () => new Response("synthetic-account", { status: 403 });

test("a refused question about the last release stops it without the answer's text", async () => {
  await assert.rejects(
    released(env, refuse),
    /^Error: Cloudflare answered 403 about the last release$/u,
  );
});
