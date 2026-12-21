import { execFileSync } from "node:child_process";
import { constants, createHash, createPublicKey, createVerify } from "node:crypto";
import { fileURLToPath } from "node:url";

const inspector = fileURLToPath(new URL("./manifest.py", import.meta.url));
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function requireValid(condition) {
  if (!condition) throw new Error("Invalid managed Pateat release");
}

// Chromium's local packer emits a single RSA-2048 proof followed by signed_header_data.
// Match this exact crx3.proto encoding. Other proof sets and encodings require review.
function signedArchive(crx) {
  let offset = 0;
  function take(size) {
    const bytes = crx.subarray(offset, offset + size);
    requireValid(bytes.length === size);
    offset += size;
    return bytes;
  }
  function expect(...bytes) {
    requireValid(take(bytes.length).equals(Buffer.from(bytes)));
  }
  requireValid(take(4).equals(Buffer.from("Cr24")) && take(4).readUInt32LE() === 3);
  const headerSize = take(4).readUInt32LE();
  expect(0x12, 0xac, 0x04); // sha256_with_rsa, 556 bytes
  expect(0x0a, 0xa6, 0x02); // public_key, 294 bytes
  const spki = take(294);
  expect(0x12, 0x80, 0x02); // signature, 256 bytes
  const signature = take(256);
  expect(0x82, 0xf1, 0x04, 0x12); // signed_header_data, 18 bytes
  const signed = take(18);
  requireValid(offset === 12 + headerSize && signed[0] === 0x0a && signed[1] === 16);
  const archive = crx.subarray(offset);
  const key = createPublicKey({ key: spki, format: "der", type: "spki" });
  requireValid(
    key.asymmetricKeyType === "rsa" &&
      key.asymmetricKeyDetails.modulusLength === 2048 &&
      key.asymmetricKeyDetails.publicExponent === 65537n &&
      key.export({ format: "der", type: "spki" }).equals(spki),
  );
  const verifier = createVerify("sha256");
  verifier.update("CRX3 SignedData\0");
  verifier.update(Buffer.from([signed.length, 0, 0, 0])); // little-endian uint32
  verifier.update(signed);
  verifier.update(archive);
  requireValid(verifier.verify({ key, padding: constants.RSA_PKCS1_PADDING }, signature));
  const hash = sha256(spki).slice(0, 32);
  requireValid(signed.subarray(2).toString("hex") === hash);
  const id = hash.replace(/./gu, (digit) => "abcdefghijklmnop"[Number.parseInt(digit, 16)]);
  return { archive, id };
}

/** Validate a local release pair. The caller separately establishes publisher and provenance. */
export function verifyManaged({ pin, checksums, zip, crx }) {
  requireValid(typeof pin === "string" && typeof checksums === "string");
  const match = /^risu729\/pateat v(\d{1,5}\.\d{1,5}\.\d{1,5}) ([a-f0-9]{64})\n$/u.exec(pin);
  requireValid(match);
  const [, version, digest] = match;
  requireValid(
    version !== "0.0.0" &&
      version.split(".").every((n) => String(Number(n)) === n && Number(n) <= 65535),
  );
  requireValid(Buffer.isBuffer(zip) && zip.length > 0);
  requireValid(Buffer.isBuffer(crx) && crx.length > 0 && crx.length <= 25 * 1024 * 1024);
  const snapshot = Buffer.from(crx);
  requireValid(sha256(snapshot) === digest);
  const ordinary = `${sha256(zip)}  pateat-${version}-chrome.zip\n`;
  const managed = `${digest}  pateat-${version}-managed.crx\n`;
  requireValid(checksums === ordinary + managed || checksums === managed + ordinary);
  const { archive, id } = signedArchive(snapshot);
  execFileSync("/usr/bin/python3", ["-I", "-B", "-S", inspector, version], {
    env: {},
    input: archive,
    stdio: ["pipe", "ignore", "ignore"],
    timeout: 10_000,
    killSignal: "SIGKILL",
  });
  return Object.freeze({ version, id, sha256: digest });
}
