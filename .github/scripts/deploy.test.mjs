import assert from "node:assert/strict";
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { currentImage, deploy, ownValues, released, workerIds } from "./deploy.mjs";

const env = {
  CLOUDFLARE_ACCOUNT_ID: "synthetic-account",
  CLOUDFLARE_API_TOKEN: "synthetic-token",
  GITHUB_SHA: "0123456789abcdef0123456789abcdef01234567",
  CONTENTS: "a".repeat(64),
  MCP_HOST: "mcp.example.test",
  FILES_HOST: "files.example.test",
  ACCESS_ISSUER: "https://owner-test.cloudflareaccess.com",
  ACCESS_AUDIENCE: "test-app",
  OWNER_SUBJECT: "test-user",
  MCP_WORKER_ID: "b".repeat(32),
  OBJECTS_KEY: "c".repeat(64),
};

test("the release sends each secret of the configuration", () => {
  let result;
  let path;
  deploy(env, (file, commit, digest) => {
    path = file;
    assert.equal(commit, env.GITHUB_SHA);
    assert.equal(digest, env.CONTENTS);
    const opened = openSync(file);
    assert.equal(fstatSync(opened).mode & 0o777, 0o600);
    result = JSON.parse(readFileSync(opened, "utf8"));
    closeSync(opened);
  });
  assert.equal(existsSync(path), false);
  const config = new URL("../../cloudflare.config.ts", import.meta.url);
  const secrets = [...readFileSync(config, "utf8").matchAll(/(\w+): bindings\.secret\(\)/gu)];
  assert.deepEqual(result, Object.fromEntries(secrets.map(([, secret]) => [secret, env[secret]])));
});

test("a missing or padded setting stops the release before cf runs", () => {
  for (const value of [undefined, "", " files.example.test", "files.example.test\n"])
    assert.throws(
      () => deploy({ ...env, FILES_HOST: value }, assert.fail),
      /^Error: Missing or padded: FILES_HOST$/u,
    );
});

test("cf leaves the commit and the digest on the version", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "lustret-cf-"));
  const { PATH } = process.env;
  t.after(() => {
    process.env.PATH = PATH;
    rmSync(directory, { recursive: true });
  });
  const log = join(directory, "arguments");
  writeFileSync(join(directory, "cf"), `#!/bin/sh\necho "$@" >'${log}'\n`, { mode: 0o700 });
  process.env.PATH = `${directory}:${PATH}`;
  deploy(env);
  const sentArguments = readFileSync(log, "utf8");
  assert.ok(sentArguments.includes(` --message ${env.GITHUB_SHA} --tag ${env.CONTENTS} `));
});

test("the settings are removed after a failed release", () => {
  let path;
  const failure = new Error("failed");
  assert.throws(
    () =>
      deploy(env, (file) => {
        path = file;
        throw failure;
      }),
    failure,
  );
  assert.equal(existsSync(path), false);
});

const commit = env.GITHUB_SHA;
const digest = env.CONTENTS;

// Cloudflare with this message and tag on the active version, which runs an image.
// Without a message the Worker has no version.
function cloudflare(message, containers, tag = digest) {
  return (url, { headers }) => {
    const { host, pathname } = new URL(url);
    assert.equal(host, "api.cloudflare.com");
    assert.equal(headers.Authorization, `Bearer ${env.CLOUDFLARE_API_TOKEN}`);
    const [kind, id] = pathname.split("/scripts/lustret-runtime/")[1].split("/");
    if (!message) return new Response("synthetic-account", { status: 404 });
    const newest = { versions: [{ version_id: "newest", percentage: 100 }] };
    const older = { versions: [{ version_id: "older", percentage: 100 }] };
    if (kind === "deployments") return Response.json({ result: { deployments: [newest, older] } });
    assert.equal(id, "newest");
    const annotations = { "workers/message": message, "workers/tag": tag };
    const resources = { script_runtime: { containers } };
    return Response.json({ result: { id, annotations, resources } });
  };
}

test("the last release is known by its commit and its digest", async () => {
  assert.equal(await released(env, cloudflare(commit)), `${commit} ${digest}`);
  for (const [message, tag] of [
    [commit, null],
    [commit, "by hand"],
    ["by hand", digest],
    [undefined, digest],
  ])
    // oxlint-disable-next-line no-await-in-loop -- One answer after another.
    assert.equal(await released(env, cloudflare(message, undefined, tag)), null);
});

const task = (browser) => [{ class_name: "Other" }, { class_name: "Task", images: { browser } }];

test("the image to keep is the browser of the version that runs", async () => {
  const image = `registry.cloudflare.com/${"d".repeat(32)}/lustret-guest-browser@sha256:${"e".repeat(64)}`;
  const kept = (containers) => currentImage(env, cloudflare(commit, containers));
  assert.equal(await kept(task(image)), `${commit} ${image}`);
  assert.equal(await currentImage(env, cloudflare("by hand", task(image))), null);
  // Anything else has no fixed content, or is not from this registry.
  for (const containers of [
    undefined,
    [],
    task(undefined),
    task(image.split("@")[0]),
    task(image.replace("registry.cloudflare.com", "registry.example.test")),
    task(`${image}\nkept=other`),
  ])
    // oxlint-disable-next-line no-await-in-loop -- One answer after another.
    assert.equal(await kept(containers), null);
  assert.equal(await currentImage(env, cloudflare()), null);
});

test("the release reads the IDs of both Workers", async () => {
  const ids = { mcp: env.MCP_WORKER_ID, runtime: "d".repeat(32) };
  const answers =
    (known) =>
    (url, { headers }) => {
      assert.equal(headers.Authorization, `Bearer ${env.CLOUDFLARE_API_TOKEN}`);
      const id = known[new URL(url).pathname.split("/workers/workers/lustret-")[1]];
      return Response.json({ result: { id } });
    };
  assert.deepEqual(await workerIds(env, answers(ids)), ids);
  for (const mcp of [undefined, "", "synthetic", `${ids.mcp}0`])
    // oxlint-disable-next-line no-await-in-loop -- One answer after another.
    await assert.rejects(
      workerIds(env, answers({ ...ids, mcp })),
      /^Error: No ID for lustret-mcp$/u,
    );
  await assert.rejects(workerIds(env, refuse), /^Error: Cloudflare answered 403 about the ID of/u);
});

test("each release makes another key for the objects", () => {
  const [one, two] = [1, 2].map(() => ownValues({ mcp: env.MCP_WORKER_ID }));
  assert.equal(one.MCP_WORKER_ID, env.MCP_WORKER_ID);
  assert.match(one.OBJECTS_KEY, /^[0-9a-f]{64}$/u);
  assert.notEqual(one.OBJECTS_KEY, two.OBJECTS_KEY);
});

const refuse = () => new Response("synthetic-account", { status: 403 });

test("a refused question about the last release stops it without the answer's text", async () => {
  await assert.rejects(
    released(env, refuse),
    /^Error: Cloudflare answered 403 about the last release$/u,
  );
});
