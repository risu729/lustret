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
  CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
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

function sent(worker, values = env) {
  let result;
  let path;
  deploy(worker, values, (name, file, commit, digest) => {
    path = file;
    assert.equal(name, worker);
    assert.equal(commit, env.GITHUB_SHA);
    assert.equal(digest, env.CONTENTS);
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
  const account = { ...env, CLOUDFLARE_ACCOUNT_ID: "synthetic/../account" };
  assert.throws(
    () => deploy("runtime", account, assert.fail),
    /^Error: CLOUDFLARE_ACCOUNT_ID is not an ID$/u,
  );
  assert.throws(() => deploy("other", env, assert.fail), /Unknown Worker/u);
});

// A program that the release starts in place of cf. Without one it finds none.
function standIn(t, script) {
  const directory = mkdtempSync(join(tmpdir(), "lustret-cf-"));
  const { PATH } = process.env;
  t.after(() => {
    process.env.PATH = PATH;
    rmSync(directory, { recursive: true });
  });
  if (script) writeFileSync(join(directory, "cf"), `#!/bin/sh\n${script}\n`, { mode: 0o700 });
  process.env.PATH = script ? `${directory}:${PATH}` : directory;
  return directory;
}

test("cf leaves the commit and the digest on the version", (t) => {
  const directory = standIn(t, `echo "$@" >"$(dirname "$0")/arguments"`);
  deploy("mcp", env);
  const sentArguments = readFileSync(join(directory, "arguments"), "utf8");
  assert.ok(sentArguments.includes(` --message ${env.GITHUB_SHA} --tag ${env.CONTENTS} `));
});

for (const [reason, script] of [
  ["exit 3", "exit 3"],
  ["SIGKILL", "kill -KILL $$"],
  ["ENOENT", null],
])
  test(`a failed release tells how cf ended: ${reason}`, (t) => {
    standIn(t, script);
    assert.throws(
      () => deploy("mcp", env),
      new RegExp(`^Error: The release of lustret-mcp failed \\(${reason}\\)$`, "u"),
    );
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

const commit = env.GITHUB_SHA;
const earlier = commit.replace("0", "f");
const digest = env.CONTENTS;

// Cloudflare with these messages and tags on the active versions, which run an
// image.
function cloudflare(messages, containers, tags = { runtime: digest, mcp: digest }) {
  return (url, { headers }) => {
    const { host, pathname } = new URL(url);
    assert.equal(host, "api.cloudflare.com");
    assert.equal(headers.Authorization, `Bearer ${env.CLOUDFLARE_API_TOKEN}`);
    const [worker, kind, id] = pathname.split("/scripts/lustret-")[1].split("/");
    if (!(worker in messages)) return new Response("synthetic-account", { status: 404 });
    const newest = { versions: [{ version_id: "newest", percentage: 100 }] };
    const older = { versions: [{ version_id: "older", percentage: 100 }] };
    if (kind === "deployments")
      return Response.json({ success: true, result: { deployments: [newest, older] } });
    assert.equal(id, "newest");
    const annotations = { "workers/message": messages[worker], "workers/tag": tags[worker] };
    const resources = { script_runtime: { containers } };
    return Response.json({ success: true, result: { id, annotations, resources } });
  };
}

test("a complete release is the commit and the digest that both Workers name", async () => {
  const both = { runtime: commit, mcp: commit };
  assert.equal(await released(env, cloudflare(both)), `${commit} ${digest}`);
  // Without a tag on both, or after only one Worker followed a new setting.
  for (const tags of [
    {},
    { runtime: digest },
    { runtime: "b".repeat(64), mcp: digest },
    { runtime: "by hand", mcp: "by hand" },
  ])
    // oxlint-disable-next-line no-await-in-loop -- One answer after another.
    assert.equal(await released(env, cloudflare(both, undefined, tags)), null);
});

for (const [name, messages] of [
  ["only the private Worker was released", { runtime: commit, mcp: earlier }],
  ["the public Worker has no version", { runtime: commit }],
  ["no Worker has a version", {}],
  ["somebody released by hand", { runtime: "by hand", mcp: "by hand" }],
])
  test(`a release is not complete when ${name}`, async () => {
    assert.equal(await released(env, cloudflare(messages)), null);
  });

const task = (browser) => [{ class_name: "Other" }, { class_name: "Task", images: { browser } }];
const reference = `registry.cloudflare.com/${"d".repeat(32)}/lustret-guest-browser@sha256:${"e".repeat(64)}`;

test("no version counts while none or several of a Worker run", async () => {
  const complete = {
    annotations: { "workers/message": commit, "workers/tag": digest },
    resources: { script_runtime: { containers: task(reference) } },
  };
  const one = { version_id: "newest", percentage: 50 };
  for (const deployments of [undefined, [], [{ versions: [] }], [{ versions: [one, one] }]]) {
    const answers = (url) =>
      Response.json({
        success: true,
        result: url.endsWith("/deployments") ? { deployments } : complete,
      });
    // oxlint-disable-next-line no-await-in-loop -- One answer after another.
    assert.equal(await released(env, answers), null);
    // oxlint-disable-next-line no-await-in-loop -- One answer after another.
    assert.equal(await currentImage(env, answers), null);
  }
});

test("the image to keep is the browser of the private Worker that runs", async () => {
  const image = reference;
  const kept = (containers) => currentImage(env, cloudflare({ runtime: commit }, containers));
  assert.equal(await kept(task(image)), `${commit} ${image}`);
  assert.equal(await currentImage(env, cloudflare({ runtime: "by hand" }, task(image))), null);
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
  assert.equal(await currentImage(env, cloudflare({})), null);
});

test("the release reads the IDs of both Workers", async () => {
  const ids = { mcp: env.MCP_WORKER_ID, runtime: "d".repeat(32) };
  const answers =
    (known) =>
    (url, { headers }) => {
      assert.equal(headers.Authorization, `Bearer ${env.CLOUDFLARE_API_TOKEN}`);
      const id = known[new URL(url).pathname.split("/workers/workers/lustret-")[1]];
      return Response.json({ success: true, result: { id } });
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

const failed = () => Response.json({ success: false, errors: ["synthetic-account"] });
const refuse = () => new Response("synthetic-account", { status: 403 });

test("a refused question about the last release stops it without the answer's text", async () => {
  await assert.rejects(
    released(env, refuse),
    /^Error: Cloudflare answered 403 about the last release$/u,
  );
  await assert.rejects(
    released(env, failed),
    /^Error: Cloudflare gave no result about the last release$/u,
  );
});
