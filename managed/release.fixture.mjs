import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { crc32, deflateRawSync } from "node:zlib";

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

const numbers = (...pairs) =>
  Buffer.concat(
    pairs.map(([bytes, value]) => {
      const number = Buffer.alloc(bytes);
      number.writeUIntLE(value, 0, bytes);
      return number;
    }),
  );

// A ZIP as Chrome's packer writes it. A file can claim other values than it has:
// before and listed replace those in the record before it and in the list at the end.
export function zip(files) {
  const [bodies, list] = [[], []];
  let offset = 0;
  for (const {
    name,
    content = "",
    stored = false,
    before = {},
    listed = {},
    after = "",
  } of files) {
    const bytes = Buffer.from(content);
    const packed = stored ? bytes : deflateRawSync(bytes);
    const data = Buffer.concat([packed, Buffer.from(after)]);
    const facts = {
      flags: 0x800,
      method: stored ? 0 : 8,
      checksum: crc32(bytes),
      packed: data.length,
      size: bytes.length,
      extra: "",
      comment: "",
      kind: 0,
      name,
      offset,
    };
    const shared = ({ flags, method, checksum, packed: length, size: whole, name: path }) =>
      numbers(
        [2, flags],
        [2, method],
        [4, 0],
        [4, checksum],
        [4, length],
        [4, whole],
        [2, path.length],
      );
    const own = { ...facts, extra: Buffer.from([1, 0, 16, 0, ...Buffer.alloc(16)]), ...before };
    const body = Buffer.concat([
      numbers([4, 0x04034b50], [2, 45]),
      shared(own),
      numbers([2, own.extra.length]),
      Buffer.from(own.name),
      Buffer.from(own.extra),
      data,
    ]);
    const last = { ...facts, ...listed };
    list.push(
      numbers([4, 0x02014b50], [2, 0], [2, 20]),
      shared(last),
      numbers(
        [2, last.extra.length],
        [2, last.comment.length],
        [4, 0],
        [2, 0],
        [2, last.kind << 12],
      ),
      numbers([4, last.offset]),
      Buffer.from(last.name + last.extra + last.comment),
    );
    bodies.push(body);
    offset += body.length;
  }
  const listing = Buffer.concat(list);
  const count = files.length;
  return Buffer.concat([
    ...bodies,
    listing,
    numbers(
      [4, 0x06054b50],
      [4, 0],
      [2, count],
      [2, count],
      [4, listing.length],
      [4, offset],
      [2, 0],
    ),
  ]);
}

// The files of a small extension with these bytes as its manifest.
export const contents = (bytes, { extra = [], background = "void 0;" } = {}) => [
  { name: "manifest.json", content: bytes },
  { name: "background.js", content: background },
  ...["scripts/login.js", "scripts/passkey.js", ...extra].map((name) => ({
    name,
    content: name.endsWith("/") ? "" : "void 0;",
  })),
];

export const archive = (bytes, { stored = false, ...options } = {}) =>
  zip(contents(bytes, options).map((file) => Object.assign(file, { stored })));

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
export function release(bytes, regular, v = version) {
  const sha = digest(bytes);
  return {
    pin: "risu729/pateat v" + v + " " + sha + "\n",
    checksums:
      digest(regular) +
      "  pateat-" +
      v +
      "-chrome.zip\n" +
      sha +
      "  pateat-" +
      v +
      "-managed.crx\n",
    zip: regular,
    crx: bytes,
  };
}
