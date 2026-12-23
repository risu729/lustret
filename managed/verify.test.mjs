import assert from "node:assert/strict";
import { test } from "node:test";
import {
  archive,
  build,
  digest,
  id,
  identifier,
  login,
  manifest,
  pack,
  passkey,
  permissions,
  release as releaseOf,
  version,
} from "./release.fixture.mjs";
import { verifyManaged } from "./verify.mjs";

const zip = build({ key: "ordinary", permissions: permissions.slice(0, -1) });
const body = build();
const crx = pack(body);
const release = (bytes = crx, v = version) => releaseOf(bytes, zip, v);
test("the receipt binds the canonical pin, both release files and the signing ID", () => {
  const input = release();
  const receipt = verifyManaged(input);
  assert.deepEqual(receipt, { version, id, sha256: digest(crx), size: crx.length });
  assert.ok(Object.isFrozen(receipt));
  const [ordinary, managed] = input.checksums.split("\n");
  assert.deepEqual(
    verifyManaged({ ...input, checksums: managed + "\n" + ordinary + "\n" }),
    receipt,
  );
  const next = "1.0.65535";
  const bytes = pack(build({ version: next }, { stored: true }));
  assert.deepEqual(verifyManaged(release(bytes, next)), {
    version: next,
    id,
    sha256: digest(bytes),
    size: bytes.length,
  });
});

test("the Pateat release pin names exactly one Chrome-compatible version and digest", () => {
  const input = release();
  for (const pin of [
    input.pin.replace("risu729", "example"),
    input.pin.replace(" v", " "),
    input.pin.replace(digest(crx), digest(zip)),
    input.pin.trimEnd(),
    input.pin + input.pin,
  ])
    assert.throws(() => verifyManaged({ ...input, pin }));
  for (const v of ["0.0.0", "0.1", "0.01.0", "1.0.0-rc.1", "1.2.3.4", "65536.0.0"]) {
    const bytes = pack(build({ version: v }));
    assert.throws(() => verifyManaged(release(bytes, v)));
  }
});

test("both checksums are unique, complete and tied to the exact filenames and bytes", () => {
  const input = release();
  const [ordinary, managed] = input.checksums.split("\n");
  for (const checksums of [
    ordinary + "\n",
    managed + "\n",
    input.checksums + managed + "\n",
    ordinary + "\n" + ordinary + "\n",
    input.checksums.replace("  ", " "),
    input.checksums.replace("0.1.0", "0.1.1"),
    input.checksums.replace("-managed.crx", "-test.crx"),
    input.checksums.replace(digest(crx), digest(zip)),
    input.checksums.trimEnd(),
  ])
    assert.throws(() => verifyManaged({ ...input, checksums }));
  assert.throws(() => verifyManaged({ ...input, zip: body }));
  assert.throws(() => verifyManaged({ ...input, crx: pack(zip) }));
  assert.throws(() =>
    verifyManaged({
      ...input,
      zip: Buffer.alloc(0),
      checksums: input.checksums.replace(digest(zip), digest(Buffer.alloc(0))),
    }),
  );
});

test("matching release digests still require a valid CRX3 proof and the signer's own ID", () => {
  const legacy = Buffer.from(crx);
  legacy.writeUInt32LE(2, 4);
  for (const bytes of [
    legacy,
    crx.subarray(0, 12),
    body,
    pack(body, { signedId: Buffer.alloc(16) }),
    pack(body, { signedBody: zip }),
    pack(body, { signedId: identifier.subarray(0, 15) }),
  ])
    assert.throws(() => verifyManaged(release(bytes)));
});

test("ordinary, probe and unreviewed extension grants cannot replace the managed release", () => {
  for (const patch of [
    { key: "ordinary" },
    { name: "Probe" },
    { version: "0.1.1" },
    { manifest_version: 2 },
    { permissions: permissions.slice(0, -1) },
    { permissions: [...permissions, "tabs"] },
    { permissions: [...permissions, "nativeMessaging"] },
    { host_permissions: ["https://*/*", "http://127.0.0.1/*"] },
    { optional_permissions: ["cookies"] },
    { optional_host_permissions: ["<all_urls>"] },
    { externally_connectable: { ids: ["*"] } },
    { web_accessible_resources: [] },
    { update_url: "https://example.test/update" },
    { content_security_policy: { extension_pages: "default-src 'self'" } },
    { content_security_policy: undefined },
    { additional_setting: true },
    { background: { service_worker: "missing.js" } },
    { content_scripts: [{ ...login, js: ["unknown.js"] }] },
    { content_scripts: [login, { ...passkey, matches: ["file:///*"] }] },
    { content_scripts: [{ ...login, match_about_blank: true }] },
    { content_scripts: [{ ...login, match_origin_as_fallback: true }] },
  ])
    assert.throws(() => verifyManaged(release(pack(build(patch)))), JSON.stringify(patch));
});

test("reviewed WXT declarations, directory names and entry limits apply together", () => {
  const shape = {
    minimum_chrome_version: "145",
    background: { service_worker: "background.js", type: "module" },
    content_scripts: [
      { ...login, all_frames: true, run_at: "document_start", world: "MAIN" },
      passkey,
    ],
  };
  // The fixture already supplies the manifest, worker and two scripts.
  const extra = Array.from({ length: 1020 }, (_, index) => "assets/" + index + ".js");
  assert.equal(verifyManaged(release(pack(build(shape, { extra })))).id, id);
  for (const paths of [[...extra, "extra.js"], ["Manifest.json"], ["scripts"], ["unexpected.pem"]])
    assert.throws(() => verifyManaged(release(pack(build(shape, { extra: paths })))));
});

test("the signed manifest is bounded, unique and valid UTF-8 JSON", () => {
  const text = JSON.stringify(manifest);
  const atLimit = pack(archive(Buffer.from(text.padEnd(65536))));
  assert.equal(verifyManaged(release(atLimit)).id, id);
  for (const bytes of [
    Buffer.from(text.replace("{", '{"name":"Pateat",')),
    Buffer.from(text.replace("{", '{"na\\u006de":"Pateat",')),
    Buffer.concat([
      Buffer.from(text.slice(0, -1) + ',"description":"'),
      Buffer.from([255]),
      Buffer.from('"}'),
    ]),
    Buffer.from(text.padEnd(65537)),
  ])
    assert.throws(() => verifyManaged(release(pack(archive(bytes)))));
});
