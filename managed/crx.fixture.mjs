// Sign a synthetic extension as the Pateat packer does. The key exists only in
// this process.
import { createHash, generateKeyPairSync, sign } from "node:crypto";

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
