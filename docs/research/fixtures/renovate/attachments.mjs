import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile, mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { GlobalConfig } from "./node_modules/renovate/dist/config/global.js";
import { extractPackageFile } from "./node_modules/renovate/dist/modules/manager/custom/regex/index.js";
import { GithubReleaseAttachmentsDatasource } from "./node_modules/renovate/dist/modules/datasource/github-release-attachments/index.js";
import { api as semver } from "./node_modules/renovate/dist/modules/versioning/semver/index.js";
import { doAutoReplace } from "./node_modules/renovate/dist/workers/repository/update/branch/auto-replace.js";

import { init } from "./node_modules/renovate/dist/logger/index.js";
await init();
const cfg = JSON.parse(await readFile(new URL("combo.json", import.meta.url), "utf8"));
const mgr = cfg.customManagers[0];
const dir = await mkdtemp(join(process.cwd(), "fixture-"));
await mkdir(join(dir, "runtime"));
GlobalConfig.set({ localDir: dir, cacheDir: join(dir, "cache"), platform: "github" });
const packageFile = "runtime/pateat.lock",
  packageName = "risu729/pateat";
const raw = (v) => "fixture for " + v;
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const lock = (tag, sha) => packageName + " " + tag + " " + sha + "\n";
const crx = (v) => "pateat-" + v.slice(1) + "-managed.crx";
const zip = (v) => "pateat-" + v.slice(1) + "-chrome.zip";

function release(tag, kind = "ok") {
  const bytes = { [zip(tag)]: raw(zip(tag)), [crx(tag)]: raw(crx(tag)) };
  if (kind === "onlyZip") delete bytes[crx(tag)];
  if (kind === "renamed") {
    bytes["other.crx"] = bytes[crx(tag)];
    delete bytes[crx(tag)];
  }
  if (kind !== "noSums") {
    bytes.SHA256SUMS = Object.entries(bytes)
      .map(([name, data]) => digest(data) + "  " + name + "\n")
      .join("");
  }
  if (kind === "changedBytes") bytes[crx(tag)] += "changed";
  const url = "https://github.com/" + packageName + "/releases/download/" + tag + "/";
  const assets = Object.keys(bytes).map((name) => ({
    name,
    size: bytes[name].length,
    browser_download_url: url + name,
  }));
  return {
    tag_name: tag,
    assets,
    bytes,
    html_url: "https://github.com/" + packageName + "/releases/tag/" + tag,
  };
}

async function trial(tag, next, kind, oldKind = "ok", oldDigest = digest(raw(crx(tag)))) {
  const oldRel = release(tag, oldKind),
    newRel = release(next, kind);
  const rel = new Map(
    [oldRel, newRel].map((r) => [
      "https://api.github.com/repos/" + packageName + "/releases/tags/" + r.tag_name,
      r,
    ]),
  );
  const mock = new Map(
    [oldRel, newRel].flatMap((r) => r.assets.map((a) => [a.browser_download_url, r.bytes[a.name]])),
  );
  const get = (url) => {
    assert(mock.has(url));
    return mock.get(url);
  };
  const ds = new GithubReleaseAttachmentsDatasource();
  ds.http = {
    getJsonUnchecked: async (url) => {
      assert(rel.has(url));
      return { body: rel.get(url) };
    },
    getText: async (url) => ({ body: get(url) }),
    stream: (url) => Readable.from([Buffer.from(get(url))]),
  };
  const before = lock(tag, oldDigest);
  await writeFile(join(dir, packageFile), before);
  const extracted = extractPackageFile(before, packageFile, mgr);
  assert.equal(extracted.deps.length, 1);
  const dep = extracted.deps[0];
  assert.equal(dep.currentValue, tag);
  assert.equal(dep.currentDigest, oldDigest);
  assert.equal(dep.datasource, "github-release-attachments");
  assert.equal(dep.packageName, packageName);
  const newValue = semver.getNewValue({
    currentValue: dep.currentValue,
    currentVersion: tag,
    newVersion: next,
  });
  assert.equal(newValue, next);
  const newDigest = await ds.getDigest(dep, newValue);
  if (newDigest === null) {
    console.log(tag, next, kind, "no matching digest");
    return false;
  }
  const after = await doAutoReplace(
    { ...mgr, ...dep, manager: "regex", packageFile, depIndex: 0, newValue, newDigest },
    before,
    false,
  );
  assert.equal(after, lock(newValue, newDigest));
  assert.equal(after, await readFile(join(dir, packageFile), "utf8"));
  const ok =
    newDigest !== oldDigest &&
    newRel.bytes[crx(next)] !== undefined &&
    digest(newRel.bytes[crx(next)]) === newDigest;
  console.log(
    tag,
    next,
    kind,
    oldKind,
    oldDigest === newDigest ? "digest unchanged" : "digest updated",
    ok ? "matched" : "REJECT",
  );
  return ok;
}
assert.equal(await trial("v0.1.0", "v0.1.1", "ok"), true);
assert.equal(await trial("v0.1.1", "v0.2.0", "ok"), true);
assert.equal(await trial("v0.2.0", "v1.0.0", "ok"), true);
assert.equal(await trial("v1.0.0", "v1.0.1", "onlyZip"), false);
assert.equal(await trial("v1.0.1", "v1.0.2", "renamed"), false);
assert.equal(await trial("v1.0.2", "v1.1.0", "changedBytes"), false);
assert.equal(await trial("v1.1.0", "v1.2.0", "ok", "ok", "3".repeat(64)), false);
assert.equal(await trial("v1.2.0", "v1.2.1", "noSums", "noSums"), true);
for (const invalid of ["0.1.0", "latest", "v1.0.0-rc.1", "v1.0.0+metadata"])
  assert.equal(extractPackageFile(lock(invalid, "0".repeat(64)), packageFile, mgr), null);
import { applyPackageRules } from "./node_modules/renovate/dist/util/package-rules/index.js";
import { resolveConfigPresets } from "./node_modules/renovate/dist/config/presets/index.js";
import { mergeChildConfig } from "./node_modules/renovate/dist/config/utils.js";
import { rm } from "node:fs/promises";
const shared = await readFile(new URL("shared-config.json", import.meta.url), "utf8");
assert.equal(digest(shared), "5eef2cfcdcdd977856dc823421e75da9d077232e7d58660a3a2cf17006a83201");
const { config: defaults } = await resolveConfigPresets(JSON.parse(shared));
const merged = mergeChildConfig(defaults, { ...cfg, extends: [] });
const lookup = {
  packageFile,
  packageName,
  depName: packageName,
  manager: "regex",
  datasource: "github-release-attachments",
  updateType: "major",
};
const original = await applyPackageRules({ ...defaults, ...lookup });
assert.equal(original.minimumReleaseAge, "1 day");
const targeted = await applyPackageRules({ ...merged, ...lookup });
assert.equal(targeted.minimumReleaseAge, "0 days");
assert.equal(targeted.automerge, true);
assert.equal(targeted.automergeType, "pr");
async function checkDefaultAge(change) {
  const other = await applyPackageRules({ ...merged, ...lookup, ...change });
  assert.equal(other.minimumReleaseAge, "1 day");
}
await checkDefaultAge({ packageName: "risu729/another" });
await checkDefaultAge({ manager: "github-actions" });
await checkDefaultAge({ packageFile: "elsewhere.lock" });
console.log(
  "Shared preset 3.26.1: attachments age 1 day -> 0 days only on selected dependency, file and manager. PR automerge enabled on that match.",
);
await rm(dir, { recursive: true });
console.log("PASS");
