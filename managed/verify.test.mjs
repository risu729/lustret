import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { test } from "node:test";
import { verifyManaged } from "./verify.mjs";

// Synthetic Pateat build. No account, extension profile or private key file.
const version = "0.1.0";
const permissions = ["storage", "offscreen", "alarms", "idle"];
const login = { matches: ["http://*/*", "https://*/*"], js: ["scripts/login.js"] };
const passkey = { matches: ["http://localhost/*", "https://*/*"], js: ["scripts/passkey.js"] };
const manifest = {
  manifest_version: 3,
  name: "Pateat",
  version,
  permissions,
  host_permissions: ["https://*/*", "http://*/*"],
  background: { service_worker: "background.js" },
  content_scripts: [login, passkey],
};

// Use the standard library to produce real ZIPs with independent CRCs.
function archive(bytes, { stored = false, extra = [] } = {}) {
  return execFileSync(
    "/usr/bin/python3",
    [
      "-IBS",
      "-c",
      `
import base64, io, json, sys, zipfile
data = json.load(sys.stdin)
out = io.BytesIO()
mode = zipfile.ZIP_STORED if data["stored"] else zipfile.ZIP_DEFLATED
with zipfile.ZipFile(out, "w", compression=mode) as z:
    z.writestr("manifest.json", base64.b64decode(data["manifest"]))
    for path in ["background.js", "scripts/login.js", "scripts/passkey.js", *data["extra"]]:
        z.writestr(path, "void 0;")
sys.stdout.buffer.write(out.getvalue())
`,
    ],
    {
      input: JSON.stringify({ manifest: bytes.toString("base64"), stored, extra }),
    },
  );
}

function build(changes, options) {
  return archive(Buffer.from(JSON.stringify({ ...manifest, ...changes })), options);
}

// CRX3 uses length-delimited protobuf fields and little-endian sizes.
function varint(value) {
  const bytes = [];
  while (value >= 128) {
    bytes.push((value & 127) | 128);
    value >>>= 7;
  }
  return Buffer.from([...bytes, value]);
}

function field(index, value) {
  return Buffer.concat([varint(index * 8 + 2), varint(value.length), value]);
}

function size(value) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value);
  return bytes;
}

const digest = (value) => createHash("sha256").update(value).digest("hex");
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const spki = publicKey.export({ type: "spki", format: "der" });
const identifier = Buffer.from(digest(spki).slice(0, 32), "hex");
const alphabet = "abcdefghijklmnop";
const id = Array.from(identifier, (b) => alphabet[b >> 4] + alphabet[b & 15]).join("");

function pack(body, { signedId = identifier, signedBody = body } = {}) {
  const data = field(1, signedId);
  const input = Buffer.concat([
    Buffer.from("CRX3 SignedData\0"),
    size(data.length),
    data,
    signedBody,
  ]);
  const proof = Buffer.concat([field(1, spki), field(2, sign("sha256", input, privateKey))]);
  const header = Buffer.concat([field(2, proof), field(10000, data)]);
  return Buffer.concat([Buffer.from("Cr24"), size(3), size(header.length), header, body]);
}

const zip = build({ key: "ordinary", permissions: permissions.slice(0, -1) });
const body = build();
const crx = pack(body);
function release(bytes = crx, v = version) {
  const sha = digest(bytes);
  return {
    pin: "risu729/pateat v" + v + " " + sha + "\n",
    checksums:
      digest(zip) + "  pateat-" + v + "-chrome.zip\n" + sha + "  pateat-" + v + "-managed.crx\n",
    zip,
    crx: bytes,
  };
}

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
  const policy =
    "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'; " +
    "connect-src 'self' https: http://localhost:* http://127.0.0.1:*";
  const shape = {
    minimum_chrome_version: "145",
    content_security_policy: { extension_pages: policy },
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
