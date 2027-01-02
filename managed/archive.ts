// Review the signed ZIP of managed Pateat in memory, without writing or running its
// files. Chrome's local packer emits one plain form of ZIP. Anything that another
// reader could take differently is refused instead of interpreted.
import { crc32, inflateRawSync } from "node:zlib";

const MiB = 1024 * 1024;
const limits = { entries: 1024, path: 512, total: 128 * MiB, manifest: 64 * 1024 };

function requireValid(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(`Invalid managed Pateat release: ${reason}`);
}

// Each record that comes before a file and its copy in the list at the end.
const local = { signature: 0x04034b50, size: 30 };
const central = { signature: 0x02014b50, size: 46 };
const end = { signature: 0x06054b50, size: 22 };
// Flags, method, time, date, checksum, both sizes and the length of the name.
const common = 22;

interface Kind {
  signature: number;
  size: number;
}

function record(bytes: Buffer, at: number, { signature, size }: Kind) {
  const found = bytes.subarray(at, at + size);
  requireValid(found.length === size && found.readUInt32LE() === signature, "ZIP record");
  return found;
}

// The list must follow the last file, and the end must follow the list.
function listing(bytes: Buffer) {
  const last = bytes.length - end.size;
  requireValid(last >= 0, "ZIP end");
  const found = record(bytes, last, end);
  const [disk, start] = [found.readUInt16LE(4), found.readUInt16LE(6)];
  const [here, count] = [found.readUInt16LE(8), found.readUInt16LE(10)];
  const [size, offset] = [found.readUInt32LE(12), found.readUInt32LE(16)];
  requireValid(disk === 0 && start === 0 && here === count, "ZIP in parts");
  requireValid(count > 0 && count <= limits.entries, "number of files");
  requireValid(offset + size === last && found.readUInt16LE(20) === 0, "ZIP end");
  // Some readers look this far back for a second list with 64-bit sizes.
  requireValid(!bytes.subarray(-0xffff - 64).includes("PK\x06\x07"), "second list");
  return { count, offset, last };
}

// Before each file Chrome's packer leaves room for 64-bit sizes, which it never fills.
const unused = Buffer.from([1, 0, 16, 0, ...Array.from({ length: 16 }, () => 0)]);

interface Entry {
  name: string;
  kind: number;
  data: Buffer;
  method: number;
  checksum: number;
  size: number;
}

function* entries(bytes: Buffer): Generator<Entry> {
  const { count, offset, last } = listing(bytes);
  let at = offset;
  let from = 0;
  for (let left = count; left > 0; left -= 1) {
    const listed = record(bytes, at, central);
    const before = record(bytes, from, local);
    const shared = listed.subarray(8, 8 + common);
    requireValid(before.subarray(6, 6 + common).equals(shared), "different ZIP records");
    const [flags, method] = [shared.readUInt16LE(0), shared.readUInt16LE(2)];
    const [checksum, packed] = [shared.readUInt32LE(8), shared.readUInt32LE(12)];
    const [size, length] = [shared.readUInt32LE(16), shared.readUInt16LE(20)];
    const [extra, comment] = [listed.readUInt16LE(30), listed.readUInt16LE(32)];
    const disk = listed.readUInt16LE(34);
    const more = before.readUInt16LE(28);
    requireValid(flags === 0 || flags === 0x800, "ZIP flags");
    requireValid(method === 0 || method === 8, "compression");
    requireValid(extra === 0 && comment === 0 && disk === 0, "ZIP extension");
    requireValid(listed.readUInt32LE(42) === from, "gap between files");
    at += central.size;
    from += local.size;
    const name = bytes.subarray(at, at + length);
    requireValid(length <= limits.path, "long path");
    requireValid(bytes.subarray(from, from + length).equals(name), "different ZIP records");
    at += length;
    from += length;
    const field = bytes.subarray(from, from + more);
    requireValid(more === 0 || field.equals(unused), "ZIP extension");
    from += more + packed;
    requireValid(at <= last && from <= offset, "ZIP size");
    yield {
      name: name.toString("latin1"),
      // The upper half has the kind of file on Unix.
      kind: (listed.readUInt32LE(38) >>> 28) & 0xf,
      data: bytes.subarray(from - packed, from),
      method,
      checksum,
      size,
    };
  }
  requireValid(at === last && from === offset, "unlisted data");
}

// Node types the answer as the bytes alone, also with the option that adds the engine.
interface Inflated {
  buffer: Buffer;
  engine: { bytesWritten: number };
}

// The header only claims a size. Stop at one byte more.
function unpack({ data, method, checksum, size }: Entry) {
  let content = data;
  if (method === 8) {
    try {
      const { buffer, engine } = inflateRawSync(data, {
        info: true,
        maxOutputLength: size + 1,
      }) as unknown as Inflated;
      requireValid(engine.bytesWritten === data.length, "data after a file");
      content = buffer;
    } catch (error) {
      // Only an error of the decompression has a code.
      const code = error instanceof Error && "code" in error;
      requireValid(!code, "broken or larger file");
      throw error;
    }
  }
  requireValid(content.length === size, "wrong file size");
  requireValid(crc32(content) === checksum, "wrong checksum");
  return content;
}

// JSON.parse keeps the last one of two equal keys and takes 3.0 for 3.
function parse(bytes: Uint8Array): unknown {
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const value: unknown = JSON.parse(text);
  const open: Set<unknown>[] = [];
  for (const [token, string, colon] of text.matchAll(
    /("(?:[^"\\]|\\.)*")\s*(:)?|[{}]|-?\d[\d.eE+-]*/gu,
  )) {
    if (token === "{") open.push(new Set());
    else if (token === "}") open.pop();
    else if (colon) {
      const key: unknown = JSON.parse(String(string));
      const keys = open.at(-1);
      requireValid(keys && !keys.has(key), "repeated key");
      keys.add(key);
    } else if (!string) requireValid(/^-?\d+$/u.test(token), "number");
  }
  return value;
}

const hosts = ["https://*/*", "http://*/*"];
const permissions = ["storage", "offscreen", "alarms", "idle"];
// The default policy would block the vault client's WebAssembly.
const policy =
  "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'; " +
  "connect-src 'self' https: http://pateat.invalid";

type Fits = (value: unknown) => boolean;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string";
const isFlag = (value: unknown) => typeof value === "boolean";
const oneOf =
  (values: unknown[]): Fits =>
  (value) =>
    values.includes(value);
const exactly =
  (expected: unknown): Fits =>
  (value) =>
    JSON.stringify(value) === JSON.stringify(expected);
const listOf =
  (fits: Fits): Fits =>
  (value) =>
    Array.isArray(value) && value.length > 0 && value.every(fits);
const mapOf =
  (key: RegExp, fits: Fits): Fits =>
  (value) =>
    isObject(value) && Object.entries(value).every(([name, each]) => key.test(name) && fits(each));
// An object with no other field than these. Those in needed must be there.
const shape =
  (fields: Record<string, Fits>, needed: string[] = []): Fits =>
  (value) =>
    isObject(value) &&
    needed.every((name) => Object.hasOwn(value, name)) &&
    Object.entries(value).every(
      ([name, each]) => Object.hasOwn(fields, name) && fields[name]?.(each) === true,
    );

// The files of an archive. Only the manifest keeps its content.
type Files = Map<string, Buffer | null>;

// What managed Pateat may declare. A new field needs a review first.
function manifestFields(version: string, files: Files): Record<string, Fits> {
  const isFile = (path: unknown) => isText(path) && files.has(path);
  const icons = mapOf(/^\d{1,4}$/u, isFile);
  return {
    manifest_version: exactly(3),
    name: exactly("Pateat"),
    version: exactly(version),
    permissions: exactly(permissions),
    host_permissions: exactly(hosts),
    content_security_policy: exactly({ extension_pages: policy }),
    description: isText,
    default_locale: (locale) =>
      isText(locale) && /^\w{2,8}$/u.test(locale) && isFile(`_locales/${locale}/messages.json`),
    minimum_chrome_version: (least) => isText(least) && /^\d{1,5}(?:\.\d{1,5}){0,3}$/u.test(least),
    icons,
    action: shape({
      default_title: isText,
      default_icon: (icon) => isFile(icon) || icons(icon),
      default_popup: isFile,
    }),
    options_ui: shape({ page: isFile, open_in_tab: isFlag }, ["page"]),
    commands: mapOf(
      /^[\w-]{1,64}$/u,
      shape({ description: isText, suggested_key: mapOf(/^[a-z]{1,16}$/u, isText) }),
    ),
    background: shape({ service_worker: isFile, type: exactly("module") }, ["service_worker"]),
    // Static injection is independent of host_permissions.
    content_scripts: (scripts) =>
      Array.isArray(scripts) &&
      scripts.every(
        shape(
          {
            matches: listOf(oneOf([...hosts, "http://localhost/*"])),
            js: listOf(isFile),
            all_frames: isFlag,
            run_at: oneOf(["document_start", "document_end", "document_idle"]),
            world: oneOf(["ISOLATED", "MAIN"]),
            match_about_blank: exactly(false),
            match_origin_as_fallback: exactly(false),
          },
          ["matches", "js"],
        ),
      ),
  };
}

const needed = [
  "manifest_version",
  "name",
  "version",
  "permissions",
  "host_permissions",
  "content_security_policy",
];

function reviewManifest(bytes: Buffer, version: string, files: Files) {
  requireValid(bytes.length <= limits.manifest, "large manifest");
  const manifest = parse(bytes);
  requireValid(isObject(manifest), "manifest");
  const fields = manifestFields(version, files);
  for (const name of needed)
    requireValid(Object.hasOwn(manifest, name), `manifest without ${name}`);
  for (const [name, value] of Object.entries(manifest)) {
    requireValid(Object.hasOwn(fields, name), "unknown field of the manifest");
    requireValid(fields[name]?.(value), `${name} of the manifest`);
  }
}

/** Throws unless the archive has the plain form and the manifest of managed Pateat. */
export function reviewArchive(bytes: Buffer, version: string) {
  const files: Files = new Map();
  const [paths, parents] = [new Set<string>(), new Set<string>()];
  let total = 0;
  for (const entry of entries(bytes)) {
    const { name, kind, size } = entry;
    const isDirectory = name.endsWith("/");
    requireValid(/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\/?$/u.test(name), "path");
    requireValid(kind === 0 || kind === (isDirectory ? 0o04 : 0o10), "kind of file");
    // Chrome may write the files to a disk that ignores the case of a name.
    const path = name.replace(/\/$/u, "").toLowerCase();
    const parts = path.split("/");
    requireValid(!parts.some((part) => part.endsWith(".")), "path");
    requireValid(!paths.has(path) && !path.endsWith(".pem"), "path");
    paths.add(path);
    for (let depth = 1; depth < parts.length; depth += 1)
      parents.add(parts.slice(0, depth).join("/"));
    total += size;
    requireValid(total <= limits.total, "large files");
    const content = unpack(entry);
    if (isDirectory) requireValid(size === 0, "directory with content");
    else files.set(name, name === "manifest.json" ? content : null);
  }
  requireValid(!files.keys().some((name) => parents.has(name.toLowerCase())), "file as directory");
  const manifest = files.get("manifest.json");
  requireValid(manifest, "no manifest");
  reviewManifest(manifest, version, files);
}
