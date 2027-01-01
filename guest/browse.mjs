import assert from "node:assert/strict";
import { createHash, createPublicKey, verify } from "node:crypto";

export const native = "@opencode/browse-linux-x64";

// https://registry.npmjs.org/-/npm/v1/keys
// Changes to the public key or its expiry require review.
const publicKey = createPublicKey(`-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEY6Ya7W++7aUPzvMTrezH6Ycx3c+H
OKYCcNGybJZSCJq/fd7Qa8uuAKtdIkUQtQiEKERhAmE5lMMJhP8OkDOa2g==
-----END PUBLIC KEY-----`);
export const registryKey = Object.freeze({
  keyid: "SHA256:DhQ8wR5APBvFHLF/+Tc+AYvPOdTpcIDqOhxsBHRwC7U",
  key: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
  keytype: "ecdsa-sha2-nistp256",
  scheme: "ecdsa-sha2-nistp256",
  expires: null,
});

export function parsePin(text) {
  const pin = /^anomalyco\/browse v(\d+\.\d+\.\d+) ([a-f0-9]{64})\n$/.exec(text);
  assert.ok(pin, "Invalid browse pin");
  return { version: pin[1], sha256: pin[2] };
}

export function verifyArchive(pin, zip) {
  assert.equal(createHash("sha256").update(zip).digest("hex"), pin.sha256);
}

export function signedIntegrity(version, metadata, registry) {
  const keys = registry.keys.filter((key) => key.keyid === registryKey.keyid);
  assert.deepEqual(keys, [registryKey], "Review the npm registry key");
  assert.equal(metadata.name, native);
  assert.equal(metadata.version, version);
  const { integrity } = metadata.dist;
  assert.match(integrity, /^sha512-[a-zA-Z0-9+/]{86}==$/);

  // npm binds the package name and version to the digest of the exact tarball.
  const message = Buffer.from(native + "@" + version + ":" + integrity);
  assert.ok(
    metadata.dist.signatures.some(
      ({ keyid, sig }) =>
        keyid === registryKey.keyid &&
        verify("sha256", message, publicKey, Buffer.from(sig, "base64")),
    ),
    "Missing or invalid npm signature",
  );
  return integrity;
}

export function verifyNative(version, tarball, metadata, registry) {
  const integrity = signedIntegrity(version, metadata, registry);
  assert.equal("sha512-" + createHash("sha512").update(tarball).digest("base64"), integrity);
}

export function verifyPlatform(version, metadata) {
  assert.equal(metadata.name, native);
  assert.equal(metadata.version, version);
  assert.equal(metadata.license, "MIT");
  assert.deepEqual(metadata.os, ["linux"]);
  assert.deepEqual(metadata.cpu, ["x64"]);
  assert.deepEqual(metadata.libc, ["glibc"]);
}

export function verifyManifest(version, manifest) {
  // Also catch new capability sources such as optional permissions,
  // content scripts, an update URL or an embedded extension key.
  // Optional permissions are checked below, so that 0.5.3 and 0.5.4 both pass.
  const fixed = { ...manifest };
  delete fixed.optional_permissions;
  assert.deepEqual(Object.keys(fixed).toSorted(), [
    "action",
    "background",
    "description",
    "host_permissions",
    "icons",
    "manifest_version",
    "minimum_chrome_version",
    "name",
    "options_ui",
    "permissions",
    "version",
  ]);
  assert.equal(manifest.version, version);
  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.host_permissions, ["<all_urls>"]);
  assert.deepEqual(manifest.permissions.toSorted(), [
    "alarms",
    "debugger",
    "notifications",
    "scripting",
    "storage",
    "tabGroups",
    "tabs",
    "webNavigation",
    "webRequest",
  ]);
  // Since browse 0.5.4: requested from its settings page to copy its setup
  // prompt from a toolbar menu. Chrome grants them on a click without a prompt,
  // and a click through CDP counts, so treat them as granted: in 0.5.4 they
  // copy one fixed text to the clipboard and add one toolbar menu item.
  if ("optional_permissions" in manifest)
    assert.deepEqual(manifest.optional_permissions.toSorted(), [
      "clipboardWrite",
      "contextMenus",
      "offscreen",
    ]);
}
