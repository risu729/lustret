import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";

// Synthetic Pateat build. No account, extension profile or private key file.
export const version = "0.1.0";
export const permissions = ["storage", "offscreen", "alarms", "idle"];
export const login = { matches: ["http://*/*", "https://*/*"], js: ["scripts/login.js"] };
export const passkey = {
  matches: ["http://localhost/*", "https://*/*"],
  js: ["scripts/passkey.js"],
};
export const manifest = {
  manifest_version: 3,
  name: "Pateat",
  version,
  permissions,
  host_permissions: ["https://*/*", "http://*/*"],
  background: { service_worker: "background.js" },
  content_scripts: [login, passkey],
  content_security_policy: {
    extension_pages:
      "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'; " +
      "connect-src 'self' https: http://pateat.invalid",
  },
};

// Use the standard library to produce real ZIPs with independent CRCs.
export function archive(bytes, { stored = false, extra = [], background = "void 0;" } = {}) {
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
    z.writestr("background.js", data["background"])
    for path in ["scripts/login.js", "scripts/passkey.js", *data["extra"]]:
        z.writestr(path, "void 0;")
sys.stdout.buffer.write(out.getvalue())
`,
    ],
    {
      input: JSON.stringify({ manifest: bytes.toString("base64"), stored, extra, background }),
    },
  );
}

export function build(changes, options) {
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

export const digest = (value) => createHash("sha256").update(value).digest("hex");
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const spki = publicKey.export({ type: "spki", format: "der" });
export const identifier = Buffer.from(digest(spki).slice(0, 32), "hex");
const alphabet = "abcdefghijklmnop";
export const id = Array.from(identifier, (b) => alphabet[b >> 4] + alphabet[b & 15]).join("");

export function pack(body, { signedId = identifier, signedBody = body } = {}) {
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

// The files of a release and the pin of its managed extension.
export function release(bytes, zip, v = version) {
  const sha = digest(bytes);
  return {
    pin: "risu729/pateat v" + v + " " + sha + "\n",
    checksums:
      digest(zip) + "  pateat-" + v + "-chrome.zip\n" + sha + "  pateat-" + v + "-managed.crx\n",
    zip,
    crx: bytes,
  };
}
