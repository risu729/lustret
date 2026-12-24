import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { test } from "node:test";
import { deploy } from "./deploy.mjs";

const env = {
  CLOUDFLARE_ACCOUNT_ID: "synthetic-account",
  CLOUDFLARE_API_TOKEN: "synthetic-token",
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
  deploy(worker, values, (name, file) => {
    path = file;
    assert.equal(name, worker);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    result = JSON.parse(readFileSync(file, "utf8"));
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
