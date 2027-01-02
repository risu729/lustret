// What the guest asks for the files of its task. It holds no storage key, and every
// request stays below the prefix of the task in the bucket. in/ holds what a client
// has uploaded, and only out/ is for the guest to write.
import type { Log } from "../mcp/log.ts";
import { valid } from "./files.ts";

// 10,000 parts need about a tenth of this.
const textLimit = 1 << 20;
const identifier = /^[0-9a-f-]{36}$/u;
const size = /^\d{1,13}$/u;

class Refusal extends Error {
  readonly status: number;
  constructor(status: number) {
    super("Refused");
    this.status = status;
  }
}
function admit(ok: unknown, status = 400): asserts ok {
  if (!ok) throw new Refusal(status);
}

function pathOf(url: URL) {
  let parts: string[];
  try {
    parts = url.pathname.slice(1).split("/").map(decodeURIComponent);
  } catch {
    throw new Refusal(400);
  }
  const [folder, ...rest] = parts;
  const name = rest.at(-1) ?? "";
  const known =
    folder === "in" ? rest.length === 2 && identifier.test(rest[0] ?? "") : folder === "out";
  admit(known && (folder === "in" || rest.length === 1) && valid(name), 404);
  return { folder, path: parts.join("/") };
}

async function partsOf(request: Request) {
  const length = Number(request.headers.get("content-length") ?? Infinity);
  admit(length <= textLimit, 413);
  const parts: unknown = await request.json().catch(() => null);
  admit(Array.isArray(parts));
  return parts.map((part: { partNumber?: unknown; etag?: unknown } | null) => {
    const { partNumber, etag } = part ?? {};
    admit(
      typeof partNumber === "number" && Number.isInteger(partNumber) && typeof etag === "string",
    );
    return { partNumber, etag };
  });
}

// The name of an upload in parts has a token of its own before the one of the bucket.
// The finished file keeps the token.
const nameOf = (token: string, uploadId: string) => `${token}.${uploadId}`;
const tokenOf = (upload: string) => upload.slice(0, 36);
const uploadIdOf = (upload: string) => upload.slice(37);

interface Options {
  bucket: Pick<
    R2Bucket,
    "put" | "get" | "head" | "createMultipartUpload" | "resumeMultipartUpload"
  >;
  prefix: string;
  allow: (bytes: number) => Promise<boolean>;
  fits: (bytes: number) => Promise<boolean>;
  log?: Log;
}
// allow(bytes) resolves to whether the task may write that many more bytes, and counts
// them. fits(bytes) only looks. log notes what the bucket could not do.
export function guestFiles({ bucket, prefix, allow, fits, log = () => {} }: Options) {
  async function take(request: Request, key: string, search: URLSearchParams) {
    const length = request.headers.get("content-length");
    admit(size.test(length ?? ""), 411);
    admit(await allow(Number(length)), 403);
    const body = request.body ?? "";
    const upload = search.get("upload");
    if (upload === null) return bucket.put(key, body);
    const part = Number(search.get("part"));
    admit(Number.isInteger(part) && part >= 1 && part <= 10_000);
    return bucket.resumeMultipartUpload(key, uploadIdOf(upload)).uploadPart(part, body);
  }

  // The guest asks again if it has not heard that the first time worked.
  async function complete(key: string, upload: string, parts: R2UploadedPart[]) {
    try {
      return await bucket.resumeMultipartUpload(key, uploadIdOf(upload)).complete(parts);
    } catch (error) {
      const object = await bucket.head(key);
      if (object?.customMetadata?.["upload"] === tokenOf(upload)) return object;
      throw error;
    }
  }

  async function answer(request: Request) {
    const url = new URL(request.url);
    const { folder, path } = pathOf(url);
    const key = prefix + path;
    const { method } = request;
    if (method === "GET") {
      const object = await bucket.get(key);
      admit(object, 404);
      // With a length the guest sees when an answer was cut. Nothing may compress it.
      const headers = {
        "content-length": String(object.size),
        "content-type": "application/octet-stream",
        etag: object.httpEtag,
      };
      return new Response(object.body, { headers });
    }
    admit(folder === "out", 403);
    const { searchParams: search } = url;
    if (method === "PUT") {
      const stored = await take(request, key, search);
      if (!stored) throw new Error("Unavailable bucket");
      return Response.json({ etag: stored.etag });
    }
    if (method === "POST" && search.has("uploads")) {
      const bytes = search.get("uploads") ?? "";
      admit(size.test(bytes));
      admit(await fits(Number(bytes)), 403);
      const token = crypto.randomUUID();
      const customMetadata = { upload: token };
      const { uploadId } = await bucket.createMultipartUpload(key, { customMetadata });
      return Response.json({ upload: nameOf(token, uploadId) });
    }
    const upload = search.get("upload");
    admit(upload);
    if (method === "POST") {
      const { etag } = await complete(key, upload, await partsOf(request));
      return Response.json({ etag });
    }
    admit(method === "DELETE", 405);
    await bucket.resumeMultipartUpload(key, uploadIdOf(upload)).abort();
    return Response.json({});
  }

  return async (request: Request) => {
    try {
      return await answer(request);
    } catch (error) {
      if (error instanceof Refusal) return new Response(null, { status: error.status });
      // The guest tries again after this.
      log("file request failed", { method: request.method, error });
      return new Response(null, { status: 500 });
    }
  };
}
