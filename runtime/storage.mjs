// The files of one task, as the S3 calls that the guest's mount makes. The
// guest holds no storage key. Every call stays below the task's own prefix in
// the bucket. in/ holds what a client uploaded and is read-only here. out/ is
// for the guest.
const bucketName = "files";
const page = 1000;

class Refusal extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
  }
}

const escapes = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };
const names = Object.fromEntries(Object.entries(escapes).map(([from, to]) => [to, from]));
const escape = (text) => String(text).replace(/[&<>"']/gu, (found) => escapes[found]);
const unescape = (text) =>
  text.replace(/&(?:#(\d+)|#x([0-9a-f]+)|[a-z]+);/giu, (entity, decimal, hex) =>
    decimal || hex ? String.fromCodePoint(parseInt(decimal ?? hex, hex ? 16 : 10)) : names[entity],
  );
const element = (name, content) => `<${name}>${content}</${name}>`;
const field = (name, text) => element(name, escape(text));
const every = (text, name) =>
  Array.from(text.matchAll(new RegExp(`<${name}>([^]*?)</${name}>`, "gu")), ([, found]) => found);

function xml(name, content, status = 200) {
  const body = `<?xml version="1.0" encoding="UTF-8"?>${element(name, content)}`;
  return new Response(body, { status, headers: { "content-type": "application/xml" } });
}

function headers(object, length = object.size) {
  return {
    "accept-ranges": "bytes",
    "content-length": String(length),
    "content-type": "application/octet-stream",
    etag: object.httpEtag,
    "last-modified": object.uploaded.toUTCString(),
  };
}

function key(text) {
  let name;
  try {
    name = decodeURIComponent(text);
  } catch {
    throw new Refusal(400, "InvalidURI");
  }
  if (!name || name.length > 900) throw new Refusal(400, "KeyTooLongError");
  return name;
}
function writable(name) {
  if (!name.startsWith("out/")) throw new Refusal(403, "AccessDenied");
  return name;
}

function lengthOf(request) {
  const text = request.headers.get("content-length");
  if (!/^\d{1,13}$/u.test(text ?? "")) throw new Refusal(411, "MissingContentLength");
  return Number(text);
}

function rangeOf(header, size) {
  const [, first, last] = /^bytes=(\d+)-(\d*)$/u.exec(header) ?? [];
  if (first === undefined) throw new Refusal(400, "InvalidArgument");
  const offset = Number(first);
  const end = Math.min(last ? Number(last) : Infinity, size - 1);
  if (offset > end) throw new Refusal(416, "InvalidRange");
  return { offset, length: end - offset + 1 };
}

// allow(bytes) resolves to whether the task may write that many more bytes.
export function storage({ bucket, prefix, allow }) {
  const full = (name) => prefix + name;
  async function charge(bytes) {
    // The mount tries again after most errors, but not after this one.
    if (!(await allow(bytes))) throw new Refusal(403, "QuotaExceeded");
  }

  async function read(name, range, source = {}) {
    const head = await bucket.head(full(name));
    if (!head) throw new Refusal(404, "NoSuchKey");
    const wanted = range ? rangeOf(range, head.size) : undefined;
    // The range and the length belong to exactly this version.
    const object = await bucket.get(full(name), {
      onlyIf: { etagMatches: source.etag ?? head.etag },
      range: wanted,
    });
    if (!object?.body) throw new Refusal(412, "PreconditionFailed");
    return { object, offset: wanted?.offset, length: wanted?.length ?? head.size };
  }

  // A copy names its source with the bucket. It can read in/ too.
  async function copied(request) {
    const [, name] = /^\/?files\/(.+)$/u.exec(request.headers.get("x-amz-copy-source")) ?? [];
    if (!name) throw new Refusal(400, "InvalidArgument");
    const etag = request.headers.get("x-amz-copy-source-if-match")?.replaceAll('"', "");
    return read(key(name), request.headers.get("x-amz-copy-source-range"), { etag });
  }

  async function list(query) {
    const { objects, delimitedPrefixes, truncated, cursor } = await bucket.list({
      prefix: full(query.get("prefix") ?? ""),
      delimiter: query.get("delimiter") || undefined,
      cursor: query.get("continuation-token") || undefined,
      startAfter: query.get("start-after") ? full(query.get("start-after")) : undefined,
      limit: Math.min(Number(query.get("max-keys") ?? page) || 1, page),
    });
    return xml(
      "ListBucketResult",
      [
        field("Name", bucketName),
        field("IsTruncated", truncated),
        truncated ? field("NextContinuationToken", cursor) : "",
        ...objects.map((object) =>
          element(
            "Contents",
            field("Key", object.key.slice(prefix.length)) +
              field("LastModified", object.uploaded.toISOString()) +
              field("ETag", object.httpEtag) +
              field("Size", object.size) +
              field("StorageClass", "STANDARD"),
          ),
        ),
        ...delimitedPrefixes.map((name) =>
          element("CommonPrefixes", field("Prefix", name.slice(prefix.length))),
        ),
      ].join(""),
    );
  }

  async function put(request, name) {
    if (request.headers.has("x-amz-copy-source")) {
      const { object, length } = await copied(request);
      await charge(length);
      const written = await bucket.put(full(name), object.body);
      return xml(
        "CopyObjectResult",
        field("ETag", written.httpEtag) + field("LastModified", written.uploaded.toISOString()),
      );
    }
    await charge(lengthOf(request));
    const { httpEtag } = await bucket.put(full(name), request.body ?? "");
    return new Response(null, { headers: { etag: httpEtag } });
  }

  async function part(request, name, query) {
    const number = Number(query.get("partNumber"));
    if (!Number.isInteger(number) || number < 1 || number > 10_000)
      throw new Refusal(400, "InvalidArgument");
    const upload = bucket.resumeMultipartUpload(full(name), query.get("uploadId"));
    if (request.headers.has("x-amz-copy-source")) {
      const { object, length } = await copied(request);
      await charge(length);
      const { etag } = await upload.uploadPart(number, object.body);
      return xml("CopyPartResult", field("ETag", `"${etag}"`));
    }
    await charge(lengthOf(request));
    const { etag } = await upload.uploadPart(number, request.body ?? "");
    return new Response(null, { headers: { etag: `"${etag}"` } });
  }

  async function complete(request, name, uploadId) {
    const parts = every(await request.text(), "Part").map((text) => ({
      partNumber: Number(every(text, "PartNumber")[0]),
      etag: unescape(every(text, "ETag")[0] ?? "").replaceAll('"', ""),
    }));
    const upload = bucket.resumeMultipartUpload(full(name), uploadId);
    const { httpEtag } = await upload.complete(parts);
    return xml("CompleteMultipartUploadResult", field("Key", name) + field("ETag", httpEtag));
  }

  async function remove(request) {
    const found = every(await request.text(), "Key").map((text) => writable(unescape(text)));
    if (!found.length || found.length > page) throw new Refusal(400, "MalformedXML");
    await bucket.delete(found.map(full));
    const deleted = found.map((name) => element("Deleted", field("Key", name)));
    return xml("DeleteResult", deleted.join(""));
  }

  async function ofBucket(request, query) {
    if (request.method === "HEAD") return new Response(null);
    if (request.method === "GET" && query.get("list-type") === "2") return list(query);
    if (request.method === "POST" && query.has("delete")) return remove(request);
    throw new Refusal(501, "NotImplemented");
  }

  async function ofObject(request, name, query) {
    const { method } = request;
    if (method === "HEAD") {
      const object = await bucket.head(full(name));
      if (!object) return new Response(null, { status: 404 });
      return new Response(null, { headers: headers(object) });
    }
    if (method === "GET") {
      const { object, offset, length } = await read(name, request.headers.get("range"));
      const answer = headers(object, length);
      if (offset === undefined) return new Response(object.body, { headers: answer });
      answer["content-range"] = `bytes ${offset}-${offset + length - 1}/${object.size}`;
      return new Response(object.body, { status: 206, headers: answer });
    }
    writable(name);
    const uploadId = query.get("uploadId");
    if (method === "POST" && query.has("uploads")) {
      const upload = await bucket.createMultipartUpload(full(name));
      return xml(
        "InitiateMultipartUploadResult",
        field("Bucket", bucketName) + field("Key", name) + field("UploadId", upload.uploadId),
      );
    }
    if (method === "POST" && uploadId) return complete(request, name, uploadId);
    if (method === "PUT") return uploadId ? part(request, name, query) : put(request, name);
    if (method === "DELETE") {
      if (uploadId) await bucket.resumeMultipartUpload(full(name), uploadId).abort();
      else await bucket.delete(full(name));
      return new Response(null, { status: 204 });
    }
    throw new Refusal(501, "NotImplemented");
  }

  return async function answer(request) {
    const url = new URL(request.url);
    const [, called, rest] = /^\/([^/]*)\/?(.*)$/u.exec(url.pathname);
    try {
      if (called !== bucketName) throw new Refusal(404, "NoSuchBucket");
      if (!rest) return await ofBucket(request, url.searchParams);
      return await ofObject(request, key(rest), url.searchParams);
    } catch (error) {
      // An R2 error can be temporary. The mount tries again after a 500.
      const { status, message } =
        error instanceof Refusal ? error : { status: 500, message: "InternalError" };
      return xml("Error", field("Code", message), status);
    }
  };
}
