import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

const root = fileURLToPath(new URL("../..", import.meta.url));
const script = (name) => join(root, ".github/scripts", name);

test("the inputs of the image are the files that its build can see", () => {
  const paths = execFileSync("bash", [script("image-inputs.sh")], { encoding: "utf8" })
    .trimEnd()
    .split("\n");
  for (const path of paths) assert.ok(existsSync(join(root, path)), path);
  for (const path of ["Dockerfile", "install.sh", "debian.sh", "chrome.lock", "supervisor/src"])
    assert.ok(paths.includes(`guest/${path}`), path);
  // A change to one of these must not end tasks or move saved profiles.
  for (const path of ["installed.py", "layers.py", "check-image.sh", "check-updates.sh"])
    assert.ok(!paths.includes(`guest/${path}`), path);
  assert.ok(!paths.some((path) => /\.py$|\.test\.mjs$|README\.md$/u.test(path)));
});

// Git without the settings of the person or the runner.
const env = {
  PATH: process.env.PATH,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.test",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.test",
};

const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();

test("the checks leave out the image only if nothing of its test has changed", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "lustret-scope-"));
  t.onTestFinished(() => rmSync(directory, { recursive: true }));
  const origin = join(directory, "origin");
  const commit = (path) => {
    mkdirSync(dirname(join(origin, path)), { recursive: true });
    writeFileSync(join(origin, path), path);
    git(origin, "add", "--all");
    git(origin, "commit", "--quiet", "--message", path);
    return git(origin, "rev-parse", "HEAD");
  };
  mkdirSync(origin);
  git(origin, "init", "--quiet");
  git(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
  let copies = 0;
  const required = (...args) => {
    const copy = join(directory, String((copies += 1)));
    git(directory, "clone", "--quiet", "--depth=2", `file://${origin}`, copy);
    const answer = execFileSync("bash", [script("image-scope.sh"), ...args], {
      cwd: copy,
      env,
      encoding: "utf8",
    });
    return answer === "required=true\n" || (assert.equal(answer, "required=false\n"), false);
  };

  commit("README.md");
  const image = commit("guest/install.sh");
  assert.equal(required("HEAD^"), true);
  commit("docs/one.md");
  commit("guest/test_layers.py");
  commit("managed/fetch.test.ts");
  const last = commit("managed/README.md");
  assert.equal(required("HEAD^"), false);
  // A push of several commits starts before those of the checkout.
  assert.equal(required(image), false);
  assert.equal(required(git(origin, "rev-parse", `${image}^`)), true);
  for (const unknown of ["", "0".repeat(40), "main^{broken"]) assert.equal(required(unknown), true);
  const used = [
    "guest/installed.py",
    "managed/fetch.ts",
    "runtime/worker.mjs",
    "mcp/page/app.tsx",
    "package.json",
    "bun.lock",
    "bunfig.toml",
    "mise.toml",
    "mise.lock",
    "vitest.config.ts",
    ".github/workflows/ci.yml",
    ".github/scripts/check-image.sh",
    ".github/scripts/image-scope.sh",
  ];
  for (const path of [...used, "docs/research/fixtures/delivery/trial.py"]) {
    const before = git(origin, "rev-parse", "HEAD");
    commit(path);
    assert.equal(required(before), true, path);
  }
  assert.equal(required(last), true);
});
