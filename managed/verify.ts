import { constants, createHash, createPublicKey, createVerify } from "node:crypto";
import { reviewArchive } from "./archive.ts";
import { limit, packageReceipt } from "./receipt.ts";

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function requireValid(condition: unknown): asserts condition {
  if (!condition) throw new Error("Invalid managed Pateat release");
}

// Chromium's local packer emits a single RSA-2048 proof followed by signed_header_data.
// Match this exact crx3.proto encoding. Other proof sets and encodings require review.
function signedArchive(crx: Buffer) {
  let offset = 0;
  function take(size: number) {
    const bytes = crx.subarray(offset, offset + size);
    requireValid(bytes.length === size);
    offset += size;
    return bytes;
  }
  function expect(...bytes: number[]) {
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
      key.asymmetricKeyDetails?.modulusLength === 2048 &&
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
  const id = hash.replace(/./gu, (digit) => "abcdefghijklmnop".charAt(Number.parseInt(digit, 16)));
  return { archive, id };
}

/** The pin and the three files of one release. */
export interface Release {
  pin: string;
  checksums: string;
  zip: Buffer;
  crx: Buffer;
}

/** Validate a local release pair. The caller separately establishes publisher and provenance. */
export function verifyManaged({ pin, checksums, zip, crx }: Release) {
  requireValid(typeof pin === "string" && typeof checksums === "string");
  const [, version, digest] =
    /^risu729\/pateat v(\d{1,5}\.\d{1,5}\.\d{1,5}) ([a-f0-9]{64})\n$/u.exec(pin) ?? [];
  requireValid(version && digest);
  requireValid(Buffer.isBuffer(zip) && zip.length > 0);
  requireValid(Buffer.isBuffer(crx) && crx.length > 0 && crx.length <= limit);
  const snapshot = Buffer.from(crx);
  requireValid(sha256(snapshot) === digest);
  const ordinary = `${sha256(zip)}  pateat-${version}-chrome.zip\n`;
  const managed = `${digest}  pateat-${version}-managed.crx\n`;
  requireValid(checksums === ordinary + managed || checksums === managed + ordinary);
  const { archive, id } = signedArchive(snapshot);
  const receipt = packageReceipt({ version, id, sha256: digest, size: snapshot.length });
  reviewArchive(archive, version);
  return receipt;
}
