import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  native,
  parsePin,
  verifyArchive,
  verifyManifest,
  verifyNative,
  verifyPlatform,
} from "./browse.mjs";

function download(url, path) {
  execFileSync("curl", [
    "--fail",
    "--show-error",
    "--silent",
    "--retry",
    "3",
    "--max-time",
    "90",
    "--proto",
    "=https",
    "--proto-redir",
    "=https",
    "--location",
    "--max-filesize",
    "67108864",
    "--output",
    path,
    url,
  ]);
  return readFileSync(path);
}

const pin = parsePin(readFileSync("browse.lock", "utf8"));
const { version } = pin;
const registry = "https://registry.npmjs.org/";
const keys = download(registry + "-/npm/v1/keys", "keys.json");
const metadata = download(registry + native + "/" + version, "npm.json");
const tgz = download(registry + native + "/-/browse-linux-x64-" + version + ".tgz", "browse.tgz");
verifyNative(version, tgz, JSON.parse(metadata), JSON.parse(keys));

// Extract only regular file contents. Archive paths, links, owners and modes
// cannot create files outside this build directory.
function unpack(file) {
  return execFileSync("tar", ["-xOzf", "browse.tgz", "package/" + file], {
    maxBuffer: 64 * 1024 * 1024,
  });
}

verifyPlatform(version, JSON.parse(unpack("package.json")));
writeFileSync("browse", unpack("bin/browse"), { mode: 0o755 });
writeFileSync("LICENSE", unpack("LICENSE"));

const zip = download(
  "https://github.com/anomalyco/browse/releases/download/v" +
    version +
    "/browse-extension-" +
    version +
    ".zip",
  "extension.zip",
);
verifyArchive(pin, zip);
const files = execFileSync("unzip", ["-Z1", "extension.zip"], { encoding: "utf8" });
for (const name of files.trimEnd().split("\n")) {
  if (name.endsWith("/")) continue;
  assert.match(name, /^(?:[\w-]+\/)*[\w.-]+$/);
  assert.ok(![".", ".."].includes(name.split("/").at(-1)));
  const path = "extension/" + name;
  mkdirSync(dirname(path), { recursive: true });
  const data = execFileSync("unzip", ["-p", "extension.zip", name], {
    maxBuffer: 16 * 1024 * 1024,
  });
  writeFileSync(path, data, { flag: "wx" });
}
verifyManifest(version, JSON.parse(readFileSync("extension/manifest.json", "utf8")));
writeFileSync("version", version + "\n");
