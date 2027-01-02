import type { Granted } from "./transfers.ts";

// What a task can hand to its client: the complete files in out/. An ID stands
// for one version of a file, so a later change under the same name gets a new
// one.
const listLimit = 100;
// How much the guest of one task may write in total. A changed or renamed file
// counts again.
const budget = 20 * 1024 ** 3;
// The names that the public contract accepts, and that Linux can give a file.
// oxlint-disable-next-line no-control-regex -- A file name must not carry control characters.
const plain = /^[^/\\\u0000-\u001f\u007f]{1,255}$/u;
export const valid = (name: string) =>
  plain.test(name) &&
  name.isWellFormed() &&
  name !== "." &&
  name !== ".." &&
  new TextEncoder().encode(name).length <= 255;

/** A file that the guest has stored in the bucket. */
export interface Stored {
  name: string;
  bytes: number;
  etag: string;
}
/** A link to one file, and when it ends. */
interface Link {
  url: string;
  expires: string;
}
interface Options {
  sql: SqlStorage;
  bucket: Pick<R2Bucket, "head" | "list" | "delete">;
  prefix: string;
  issue: (file: Granted) => Promise<Link>;
}

export type TaskFiles = ReturnType<typeof taskFiles>;
export function taskFiles({ sql, bucket, prefix, issue }: Options) {
  sql.exec(`CREATE TABLE IF NOT EXISTS files (
    id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, bytes INTEGER NOT NULL, etag TEXT NOT NULL
  )`);
  sql.exec(`CREATE TABLE IF NOT EXISTS files_written (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1), bytes INTEGER NOT NULL
  )`);
  // Every link that was given out. Its upload may not have come.
  sql.exec("CREATE TABLE IF NOT EXISTS uploads (path TEXT PRIMARY KEY)");
  const known = () =>
    new Map(
      sql
        .exec<{ name: string; etag: string }>("SELECT name, etag FROM files")
        .toArray()
        .map(({ name, etag }) => [name, etag]),
    );

  const spent = () =>
    sql.exec<{ bytes: number }>("SELECT bytes FROM files_written").toArray()[0]?.bytes ?? 0;

  const drop = (name: string) => sql.exec("DELETE FROM files WHERE name = ?", name);

  return {
    list: () =>
      sql
        .exec<{ file: string; name: string; bytes: number }>(
          "SELECT id AS file, name, bytes FROM files ORDER BY rowid",
        )
        .toArray()
        .map(({ file, name, bytes }) => ({ file, name, bytes })),
    // Record a write before it starts. False if it is over the budget.
    allow(bytes: number) {
      const total = spent() + bytes;
      if (total > budget) return false;
      sql.exec("INSERT OR REPLACE INTO files_written VALUES (1, ?)", total);
      return true;
    },
    // Whether a file that comes in parts fits. Each part counts once it comes.
    fits: (bytes: number) => spent() + bytes <= budget,
    // What a browser of the task should find on its disk, as paths below /files.
    wanted: () => [
      ...sql
        .exec<{ path: string }>("SELECT path FROM uploads ORDER BY rowid")
        .toArray()
        .map(({ path }) => path),
      ...[...known().keys()].map((name) => `out/${name}`),
    ],
    // The guest reports every file that it has stored, and which are gone. Trust only
    // what the bucket has. A file of an earlier browser can be in neither list.
    async record(reported: Stored[], gone: string[] = []) {
      const names = reported.filter(({ name }) => valid(name)).slice(0, listLimit);
      const before = known();
      const found = await Promise.all(
        names.map(async (file) => {
          if (before.get(file.name) === file.etag) return file;
          const object = await bucket.head(`${prefix}out/${file.name}`);
          return object?.size === file.bytes && object.etag === file.etag ? file : null;
        }),
      );
      // No wait from here on, so that two reports cannot mix.
      const now = known();
      for (const name of gone) drop(name);
      for (const [index, { name }] of names.entries()) {
        const file = found[index];
        if (file && now.get(name) === file.etag) continue;
        drop(name);
        if (file)
          sql.exec(
            "INSERT INTO files VALUES (?, ?, ?, ?)",
            crypto.randomUUID(),
            name,
            file.bytes,
            file.etag,
          );
      }
    },
    // The path in the guest names no other upload, whatever the client calls it.
    async upload({ name, bytes }: { name: string; bytes: number }) {
      if (!this.allow(bytes)) return null;
      const path = `in/${crypto.randomUUID()}/${name}`;
      const link = await issue({ key: prefix + path, bytes });
      sql.exec("INSERT INTO uploads VALUES (?)", path);
      return { path: `/files/${path}`, ...link };
    },
    async download(file: string) {
      const [row] = sql
        .exec<Record<"name" | "etag", string> & Record<"bytes", number>>(
          "SELECT name, bytes, etag FROM files WHERE id = ?",
          file,
        )
        .toArray();
      if (!row) return null;
      const { name, bytes, etag } = row;
      const link = await issue({ key: `${prefix}out/${name}`, bytes, etag });
      return { name, bytes, ...link };
    },
    async clear() {
      const { objects, truncated } = await bucket.list({ prefix });
      if (objects.length) await bucket.delete(objects.map(({ key }) => key));
      return !truncated;
    },
  };
}
