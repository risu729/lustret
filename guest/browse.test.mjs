import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  native,
  parsePin,
  registryKey,
  signedIntegrity,
  verifyArchive,
  verifyManifest,
  verifyNative,
  verifyPlatform,
} from "./browse.mjs";

test("one stable version and attachment digest select the release", () => {
  const lock = readFileSync(new URL("./browse.lock", import.meta.url), "utf8");
  const pin = parsePin(lock);
  assert.equal(lock, "anomalyco/browse v" + pin.version + " " + pin.sha256 + "\n");
  for (const invalid of [
    lock.replace("browse", "fork"),
    lock.replace(pin.version, "next"),
    lock.replace(pin.version, "1.0.0-beta"),
    lock.replace(pin.sha256, ""),
    lock + lock,
  ])
    assert.throws(() => parsePin(invalid));

  const zip = Buffer.from("test attachment");
  const digest = createHash("sha256").update(zip).digest("hex");
  verifyArchive({ sha256: digest }, zip);
  assert.throws(() => verifyArchive({ sha256: digest }, Buffer.from("different")));
});

// Public registry metadata for the Linux x64 tarball. No native binary in tests.
const version = "0.5.1";
const signature = {
  keyid: registryKey.keyid,
  sig: "MEYCIQDp0x65Mi70QDYKHem1ZlbUVcmNqnDxB7qRCeI4hBEpdwIhAMVs3jte16aNhuQWaexBuF8FMokkU6GYH8tfvcNkZn91",
};
const dist = {
  integrity:
    "sha512-IcEFCEa+ujt5vMZgcf69wmmIFG2vGvpmb0Ea9Q7n5CxxvI7HRxOU709AeKPBkTxpE1kFe5gnKSwloWcMTk4avA==",
  signatures: [signature],
};
const metadata = { name: native, version, dist };
const registry = { keys: [registryKey] };

test("the selected registry key binds package, version and integrity", () => {
  assert.equal(signedIntegrity(version, metadata, registry), dist.integrity);
  for (const changed of [
    { ...metadata, name: "@example/browse" },
    { ...metadata, version: "0.5.2" },
    { ...metadata, dist: { ...dist, integrity: dist.integrity.replace("IcEF", "ABCD") } },
    { ...metadata, dist: { ...dist, signatures: [] } },
    { ...metadata, dist: { ...dist, signatures: [{ ...signature, keyid: "different" }] } },
  ])
    assert.throws(() => signedIntegrity(version, changed, registry));
  assert.throws(() => signedIntegrity("0.5.2", { ...metadata, version: "0.5.2" }, registry));
  assert.throws(() => verifyNative(version, Buffer.from("changed tarball"), metadata, registry));
});

test("a missing, replaced or expiring key requires review", () => {
  for (const keys of [
    [],
    [{ ...registryKey, keyid: "unknown" }],
    [{ ...registryKey, key: "different" }],
    [{ ...registryKey, expires: "2030-01-01T00:00:00.000Z" }],
  ])
    assert.throws(() => signedIntegrity(version, metadata, { keys }));
});

test("the inner package targets the same Linux x64 glibc release", () => {
  const pkg = {
    name: native,
    version,
    license: "MIT",
    os: ["linux"],
    cpu: ["x64"],
    libc: ["glibc"],
  };
  verifyPlatform(version, pkg);
  for (const patch of [
    { version: "0.5.2" },
    { license: "unknown" },
    { os: ["darwin"] },
    { cpu: ["arm64"] },
    { libc: ["musl"] },
  ])
    assert.throws(() => verifyPlatform(version, { ...pkg, ...patch }));
});

test("the extension has the expected capabilities and a build-specific identity", () => {
  const manifest = {
    version,
    name: "Test browser",
    manifest_version: 3,
    description: "Test",
    minimum_chrome_version: "125",
    icons: {},
    action: {},
    options_ui: {},
    background: { service_worker: "background.js", type: "module" },
    permissions: [
      "debugger",
      "tabs",
      "tabGroups",
      "storage",
      "alarms",
      "webNavigation",
      "webRequest",
      "scripting",
      "notifications",
    ],
    optional_permissions: ["clipboardWrite", "contextMenus", "offscreen"],
    host_permissions: ["<all_urls>"],
  };
  verifyManifest(version, manifest);
  const { optional_permissions: _, ...older } = manifest;
  verifyManifest(version, older);
  for (const patch of [
    { version: "0.5.2" },
    { key: "persistent" },
    { update_url: "https://example.invalid/" },
    { permissions: [...manifest.permissions, "cookies"] },
    { optional_permissions: [...manifest.optional_permissions, "nativeMessaging"] },
    { optional_permissions: "offscreen" },
    { optional_permissions: null },
    { optional_permissions: ["offscreen", "offscreen", "contextMenus"] },
    { optional_host_permissions: ["<all_urls>"] },
    { content_scripts: [] },
    { externally_connectable: {} },
  ])
    assert.throws(() => verifyManifest(version, { ...manifest, ...patch }));
});
