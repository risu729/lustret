import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { strict as assert } from "node:assert";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { GlobalConfig } from "./node_modules/renovate/dist/config/global.js";
import { init } from "./node_modules/renovate/dist/logger/index.js";
import { extractPackageFile } from "./node_modules/renovate/dist/modules/manager/custom/regex/index.js";
import { DebDatasource } from "./node_modules/renovate/dist/modules/datasource/deb/index.js";
import { api as deb } from "./node_modules/renovate/dist/modules/versioning/deb/index.js";
import { doAutoReplace } from "./node_modules/renovate/dist/workers/repository/update/branch/auto-replace.js";
import { applyPackageRules } from "./node_modules/renovate/dist/util/package-rules/index.js";
await init();
const cfg = JSON.parse(await readFile("combo.json", "utf8"));
const manager = cfg.customManagers.at(-1);
const dir = await mkdtemp(join(process.cwd(), "debian-test-"));
const packageFile = "runtime/chrome.lock";
await mkdir(join(dir, "runtime"));
GlobalConfig.set({ localDir: dir, cacheDir: join(dir, "cache"), platform: "github" });
const from = "159.0.8154.58-1";
const pin = (v) => "google-chrome-stable " + v + "\n";
const line = pin(from);
const { deps } = extractPackageFile(line, packageFile, manager);
assert.equal(deps.length, 1);
const dep = deps[0];
assert.equal(dep.datasource, "deb");
assert.equal(dep.currentValue, from);
assert.equal(dep.registryUrls.length, 1);
const ds = new DebDatasource();
// Keep the historical version and a newer unrelated package in an offline index.
const capture = gzipSync(
  [
    "Package: google-chrome-beta",
    "Architecture: amd64",
    "Version: 160.0.0.0-1",
    "",
    "Package: google-chrome-stable",
    "Architecture: amd64",
    "Version: 159.0.8154.112-1",
    "",
    "",
  ].join("\n"),
);
const digest = createHash("sha256").update(capture).digest("hex");
const meta = [
  "Suite: stable",
  "Date: Sun, 20 Dec 2026 00:00:00 UTC",
  "SHA256:",
  " " + digest + " " + capture.length + " main/binary-amd64/Packages.gz",
  "",
].join("\n");
const base = "https://dl.google.com/linux/chrome/deb/dists/stable/";
const seen = [];
ds.http = {
  stream(url) {
    seen.push(url);
    assert.equal(url, base + "main/binary-amd64/Packages.gz");
    return Readable.from([capture]);
  },
  async getText(url) {
    seen.push(url);
    assert.equal(url, base + "InRelease");
    return { body: meta };
  },
};
const data = await ds.fetchReleases({
  packageName: dep.packageName,
  registryUrl: dep.registryUrls[0],
});
assert(data?.releases?.length);
assert.deepEqual(seen, [base + "main/binary-amd64/Packages.gz", base + "InRelease"]);
const release = data.releases
  .map((x) => x.version)
  .filter((x) => deb.isGreaterThan(x, from))
  .toSorted(deb.sortVersions.bind(deb))
  .at(-1);
assert.equal(release, "159.0.8154.112-1");
const rules = await applyPackageRules({ ...cfg, packageFile, ...dep, manager: "regex" });
assert.equal(rules.automerge, true);
const newValue = deb.getNewValue({ currentVersion: from, currentValue: from, newVersion: release });
const after = await doAutoReplace(
  { ...manager, ...dep, manager: "regex", packageFile, depIndex: 0, newValue },
  line,
  false,
);
assert.equal(after, pin(release));
assert.equal(after, await readFile(join(dir, packageFile), "utf8"));
assert(deb.isGreaterThan("160.0.0.1-1", "159.0.8154.112-1"));
assert(deb.isGreaterThan("159.0.8154.112-2", "159.0.8154.112-1"));
console.log(
  JSON.stringify({
    datasource: dep.datasource,
    registry: dep.registryUrls[0],
    seen,
    from: line.trim(),
    to: after.trim(),
    stableOnly: true,
    checkedMajorAndRevisionOrdering: true,
  }),
);
await rm(dir, { recursive: true });
