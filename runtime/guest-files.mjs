// What the guest asks for the files of its task. It holds no storage key, and every
// request stays below the prefix of the task in the bucket. in/ holds what a client
// has uploaded, and only out/ is for the guest to write.
import { valid } from "./files.mjs";

// 10,000 parts need about a tenth of this.
const textLimit = 1 << 20;
const identifier = /^[0-9a-f-]{36}$/u;

class Refusal extends Error {
  constructor(status) {
    super("Refused");
    this.status = status;
  }
}
const admit = (ok, status = 400) => {
  if (!ok) throw new Refusal(status);
};

function pathOf(url) {
  let parts;
  try {
    parts = url.pathname.slice(1).split("/").map(decodeURIComponent);
  } catch {
    throw new Refusal(400);
  }
  const [folder, ...rest] = parts;
  const known = folder === "in" ? rest.length === 2 && identifier.test(rest[0]) : folder === "out";
  admit(known && (folder === "in" || rest.length === 1) && valid(rest.at(-1)), 404);
  return { folder, path: parts.join("/") };
}

async function partsOf(request) {
  const length = Number(request.headers.get("content-length") ?? Infinity);
  admit(length <= textLimit, 413);
  const parts = await request.json().catch(() => null);
  admit(Array.isArray(parts));
  return parts.map(({ partNumber, etag }) => {
    admit(Number.isInteger(partNumber) && typeof etag === "string");
    return { partNumber, etag };
  });
}

// allow(bytes) resolves to whether the task may write that many more bytes. log
// notes what the bucket could not do.
export function guestFiles({ bucket, prefix, allow, log = () => {} }) {
  async function take(request, key, search) {
    const length = request.headers.get("content-length");
    admit(/^\d{1,13}$/u.test(length ?? ""), 411);
    admit(await allow(Number(length)), 403);
    const body = request.body ?? "";
    const upload = search.get("upload");
    if (upload === null) return bucket.put(key, body);
    const part = Number(search.get("part"));
    admit(Number.isInteger(part) && part >= 1 && part <= 10_000);
    return bucket.resumeMultipartUpload(key, upload).uploadPart(part, body);
  }

  async function answer(request) {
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
      const { etag } = await take(request, key, search);
      return Response.json({ etag });
    }
    if (method === "POST" && search.has("uploads")) {
      const { uploadId } = await bucket.createMultipartUpload(key);
      return Response.json({ upload: uploadId });
    }
    const upload = search.get("upload");
    admit(upload);
    const multipart = bucket.resumeMultipartUpload(key, upload);
    if (method === "POST") {
      const { etag } = await multipart.complete(await partsOf(request));
      return Response.json({ etag });
    }
    admit(method === "DELETE", 405);
    await multipart.abort();
    return Response.json({});
  }

  return async (request) => {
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
