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

// What Cloudflare answers about the deployments and the versions of the public Worker.
function cloudflare(deployments, annotations) {
  return (url, { headers }) => {
    assert.equal(headers.Authorization, `Bearer ${env.CLOUDFLARE_API_TOKEN}`);
    const path = url.split("/scripts/lustret-mcp/")[1];
    if (path === "deployments") return Response.json({ result: { deployments } });
    assert.equal(path, "versions/newest");
    return Response.json({ result: { id: "newest", annotations } });
  };
}
const active = [
  { versions: [{ version_id: "newest", percentage: 100 }] },
  { versions: [{ version_id: "older", percentage: 100 }] },
];

test("the last release is the commit that the public Worker names", async () => {
  const message = (text) => cloudflare(active, { "workers/message": text });
  assert.equal(await released(env, message(env.GITHUB_SHA)), env.GITHUB_SHA);
  assert.equal(await released(env, message("by hand")), null);
  assert.equal(await released(env, cloudflare(active)), null);
  assert.equal(await released(env, cloudflare([])), null);
});

const refuse = () => new Response("synthetic-account", { status: 403 });

test("a refused question about the last release stops it without the answer's text", async () => {
  await assert.rejects(
    released(env, refuse),
    /^Error: Cloudflare answered 403 about the last release$/u,
  );
});
