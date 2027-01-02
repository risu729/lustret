import { migrate, type Step } from "./migrations.ts";

// Links that move one file between the owner's client and a task. The client
// may hold no login, so whoever has the link can use it until it expires.
const lifetime = 10 * 60 * 1000;
const token = /^[0-9a-f]{64}$/u;

async function digest(text: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return new Uint8Array(bytes).toHex();
}

/** One file in the bucket. An upload has no version yet. */
export interface Granted {
  key: string;
  bytes: number;
  etag?: string | null;
}

const tables: Step[] = [
  (sql) => {
    // etag is the version to download. An upload has none yet.
    sql.exec(`CREATE TABLE IF NOT EXISTS links (
      digest TEXT PRIMARY KEY, key TEXT NOT NULL, bytes INTEGER NOT NULL,
      etag TEXT, expires INTEGER NOT NULL
    )`);
  },
];

// One instance for all tasks. An unknown link must not create an object.
export function transferLinks(storage: DurableObjectStorage, clock: () => number = Date.now) {
  const { sql } = migrate(storage, tables);
  const expire = () => sql.exec("DELETE FROM links WHERE expires <= ?", clock());
  return {
    async issue({ key, bytes, etag = null }: Granted) {
      const link = crypto.getRandomValues(new Uint8Array(32)).toHex();
      const hidden = await digest(link);
      const expires = clock() + lifetime;
      expire();
      sql.exec("INSERT INTO links VALUES (?, ?, ?, ?, ?)", hidden, key, bytes, etag, expires);
      // This is the last link to expire. No record of a file outlives it.
      await storage.setAlarm(expires + 1000);
      return { link, expires };
    },
    expire,
    async find(link: string): Promise<Required<Granted> | null> {
      const [row] = sql
        .exec<Record<"key", string> & Record<"bytes", number> & Record<"etag", string | null>>(
          "SELECT key, bytes, etag FROM links WHERE digest = ? AND expires > ?",
          await digest(link),
          clock(),
        )
        .toArray();
      return row ? { ...row } : null;
    },
  };
}

// No copy of a file or of an answer stays behind, and nothing guesses a type.
const safe = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
const status = (code: number, headers?: Record<string, string>) =>
  new Response(null, { status: code, headers: { ...safe, ...headers } });

interface Transferring {
  bucket: Pick<R2Bucket, "get" | "put">;
  find: (link: string) => Promise<Required<Granted> | null>;
}
// Send or take exactly the file of the link. The name reaches the client in the
// tool's reply already, so no header repeats what a page has chosen.
export async function transfer(request: Request, { bucket, find }: Transferring) {
  const link = new URL(request.url).pathname.split("/").at(-1) ?? "";
  const grant = token.test(link) ? await find(link) : null;
  if (!grant) return status(404);
  const { key, bytes, etag } = grant;
  const method = etag === null ? "PUT" : "GET";
  if (request.method !== method) return status(405, { allow: method });
  if (etag !== null) {
    const object = await bucket.get(key, { onlyIf: { etagMatches: etag } });
    if (!object || !("body" in object) || !object.body) return status(404);
    return new Response(object.body, {
      headers: {
        ...safe,
        "content-type": "application/octet-stream",
        "content-length": String(object.size),
        "content-disposition": "attachment",
      },
    });
  }
  if (request.headers.get("content-length") !== String(bytes)) return status(400);
  // The first complete upload wins. A script may use it already.
  const stored = await bucket.put(key, request.body ?? "", {
    onlyIf: { etagDoesNotMatch: "*" },
  });
  return status(stored ? 201 : 409);
}
