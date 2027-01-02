import assert from "node:assert/strict";
import { test } from "vitest";
import {
  archive,
  build,
  contents,
  digest,
  type File,
  id,
  identifier,
  login,
  manifest,
  pack,
  passkey,
  permissions,
  release as releaseOf,
  version,
  zip as zipOf,
} from "./release.fixture.ts";
import { verifyManaged } from "./verify.ts";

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
    { content_scripts: [{ ...login, matches: [] }] },
    { content_scripts: [{ ...login, js: [] }] },
    { content_scripts: [{ ...login, all_frames: "true" }] },
    { content_scripts: [{ ...login, run_at: "other" }] },
    { content_scripts: [{ ...login, world: "USER_SCRIPT" }] },
    { manifest_version: "3" },
    { description: { text: "other" } },
    { default_locale: "en" },
    { default_locale: "../scripts" },
    { minimum_chrome_version: 145 },
    { icons: { 16: "missing.png" } },
    { icons: { large: "background.js" } },
    { action: { default_popup: "https://example.test/" } },
    { action: { theme_icons: [] } },
    { options_ui: { page: "missing.html" } },
    { options_ui: { open_in_tab: true } },
    { commands: { fill_card: { global: true } } },
    { commands: [] },
  ])
    assert.throws(() => verifyManaged(release(pack(build(patch)))), JSON.stringify(patch));
});

const plain = contents(Buffer.from(JSON.stringify(manifest)));
// The release with one more file, or with other claims about its last one.
const claiming = (claims: Partial<File>) =>
  zipOf([...plain, { name: "last.js", content: "void 0;", ...claims }]);
const refused = (bytes: Buffer, reason: string) =>
  assert.throws(
    () => verifyManaged(release(pack(bytes))),
    ({ message }) => message === `Invalid managed Pateat release: ${reason}`,
    reason,
  );

test("reviewed WXT declarations, directory names and entry limits apply together", () => {
  const shape = {
    description: "__MSG_extDescription__",
    default_locale: "en",
    minimum_chrome_version: "145",
    icons: { 16: "assets/0.js" },
    action: {
      default_title: "Pateat",
      default_icon: { 16: "assets/0.js" },
      default_popup: "assets/1.js",
    },
    options_ui: { page: "assets/2.js", open_in_tab: true },
    commands: { fill_card: { description: "Fill", suggested_key: { default: "Alt+P" } } },
    background: { service_worker: "background.js", type: "module" },
    content_scripts: [
      { ...login, all_frames: true, run_at: "document_start", world: "MAIN" },
      passkey,
    ],
  };
  // The fixture already supplies the manifest, worker and two scripts.
  const assets = Array.from({ length: 1017 }, (_, index) => "assets/" + index + ".js");
  const extra = ["assets/", "_locales/en/", "_locales/en/messages.json", ...assets];
  assert.equal(verifyManaged(release(pack(build(shape, { extra })))).id, id);
  const other = {
    action: { default_icon: "assets/0.js" },
    commands: { "fill-card": { description: "Fill" } },
  };
  assert.equal(verifyManaged(release(pack(build(other, { extra })))).id, id);
  refused(build(shape, { extra: [...extra, "extra.js"] }), "number of files");
});

test("the signed manifest is bounded, unique and valid UTF-8 JSON", () => {
  const text = JSON.stringify(manifest);
  const atLimit = pack(archive(Buffer.from(text.padEnd(65536))));
  assert.equal(verifyManaged(release(atLimit)).id, id);
  for (const bytes of [
    Buffer.from(`{"name":"Pateat",${text.slice(1)}`),
    Buffer.from(`{"na\\u006de":"Pateat",${text.slice(1)}`),
    Buffer.from(text.replace('"js":', '"js":["background.js"],"js":')),
    Buffer.from(text.replace(":3,", ":3.0,")),
    Buffer.from(`\uFEFF${text}`),
    Buffer.from(`{/**/${text.slice(1)}`),
    Buffer.concat([
      Buffer.from(text.slice(0, -1) + ',"description":"'),
      Buffer.from([255]),
      Buffer.from('"}'),
    ]),
    Buffer.from(text.padEnd(65537)),
  ])
    assert.throws(() => verifyManaged(release(pack(archive(bytes)))));
});

test("a file has exactly the size and the checksum that both of its records name", () => {
  assert.equal(verifyManaged(release(pack(claiming({})))).id, id);
  const both = (claims: NonNullable<File["before"]>) =>
    claiming({ before: claims, listed: claims });
  // A megabyte of zeros that claims to be small, and the reverse.
  const bomb = { content: Buffer.alloc(2 ** 20) };
  const small = { size: 7 };
  refused(claiming({ ...bomb, before: small, listed: small }), "broken or larger file");
  refused(both({ size: 8 }), "wrong file size");
  refused(both({ checksum: 1 }), "wrong checksum");
  refused(
    claiming({ stored: true, before: small, listed: small, content: "void" }),
    "wrong file size",
  );
  refused(claiming({ after: "hidden" }), "data after a file");
  refused(both({ size: 128 * 2 ** 20 }), "large files");
  for (const claims of [{ size: 8 }, { checksum: 1 }, { method: 0 }, { name: "next.js" }]) {
    refused(claiming({ before: claims }), "different ZIP records");
    refused(claiming({ listed: claims }), "different ZIP records");
  }
});

test("nothing in the archive is left for another reader to interpret", () => {
  const whole = claiming({});
  refused(Buffer.concat([whole, Buffer.from("more")]), "ZIP record");
  refused(Buffer.concat([Buffer.from("more"), whole]), "ZIP end");
  refused(claiming({ before: { flags: 0x801 }, listed: { flags: 0x801 } }), "ZIP flags");
  refused(claiming({ before: { method: 12 }, listed: { method: 12 } }), "compression");
  for (const listed of [{ extra: "more" }, { comment: "more" }])
    refused(claiming({ listed }), "ZIP extension");
  refused(claiming({ before: { extra: Buffer.from([1, 0, 0, 0]) } }), "ZIP extension");
  refused(claiming({ listed: { offset: 0 } }), "gap between files");
  refused(claiming({ listed: { packed: 2 ** 20 }, before: { packed: 2 ** 20 } }), "ZIP size");
  // A symbolic link, and a directory that is a file.
  refused(claiming({ listed: { kind: 0o12 } }), "kind of file");
  refused(claiming({ name: "last/", listed: { kind: 0o10 } }), "kind of file");
  refused(claiming({ name: "last/" }), "directory with content");
  const long = `${"a/".repeat(255)}b`;
  assert.equal(verifyManaged(release(pack(claiming({ name: `${long}c` })))).id, id);
  refused(claiming({ name: `${long}cd` }), "long path");
  for (const name of [
    "../last.js",
    "/last.js",
    "a//b.js",
    "a\\b.js",
    "last.",
    "MANIFEST.json",
    "key.pem",
  ])
    refused(claiming({ name }), "path");
  refused(claiming({ name: "background.js/last.js" }), "file as directory");
  const upper = [...plain, { name: "Last.js" }, { name: "last.js/more.js" }];
  refused(zipOf(upper), "file as directory");
  const changed = (at: number, value: number) => {
    const bytes = Buffer.from(whole);
    bytes.writeUInt16LE(value, whole.length - at);
    return bytes;
  };
  refused(changed(2, 1), "ZIP end");
  for (const at of [18, 16, 14]) refused(changed(at, 1), "ZIP in parts");
  // One file fewer in the count leaves the last one unlisted.
  const fewer = changed(14, 4);
  fewer.writeUInt16LE(4, whole.length - 12);
  refused(fewer, "unlisted data");
  refused(claiming({ stored: true, content: "PK\x06\x07" }), "second list");
  refused(zipOf([{ name: "last.js" }]), "no manifest");
  refused(zipOf([]), "number of files");
});
