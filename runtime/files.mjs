// What a task can hand to its client: the complete files in out/. An ID stands
// for one version of a file, so a later change under the same name gets a new
// one.
const listLimit = 100;
// How much the guest of one task may write in total. A rename writes the file
// again.
const budget = 20 * 1024 ** 3;
// The names that the public contract accepts.
// oxlint-disable-next-line no-control-regex -- A file name must not carry control characters.
const valid = /^[^/\\\u0000-\u001f\u007f]{1,255}$/;

export function taskFiles({ sql, bucket, prefix, issue }) {
  sql.exec(`CREATE TABLE IF NOT EXISTS files (
    id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, bytes INTEGER NOT NULL, etag TEXT NOT NULL
  )`);
  sql.exec(`CREATE TABLE IF NOT EXISTS files_written (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1), bytes INTEGER NOT NULL
  )`);

  return {
    list: () =>
      sql
        .exec("SELECT id AS file, name, bytes FROM files ORDER BY rowid")
        .toArray()
        .map(({ file, name, bytes }) => ({ file, name, bytes })),
    // Record a write before it starts. False if it is over the budget.
    allow(bytes) {
      const [row] = sql.exec("SELECT bytes FROM files_written").toArray();
      const total = (row?.bytes ?? 0) + bytes;
      if (total > budget) return false;
      sql.exec("INSERT OR REPLACE INTO files_written VALUES (1, ?)", total);
      return true;
    },
    // The guest reports every file it has now. Trust only what the bucket has.
    async record(reported) {
      const names = reported.filter(({ name }) => valid.test(name)).slice(0, listLimit);
      const found = await Promise.all(
        names.map(async ({ name, bytes }) => {
          const object = await bucket.head(`${prefix}out/${name}`);
          return object?.size === bytes ? { name, bytes, etag: object.etag } : null;
        }),
      );
      // No wait from here on, so that two reports cannot mix.
      const known = new Map(
        sql
          .exec("SELECT name, etag FROM files")
          .toArray()
          .map(({ name, etag }) => [name, etag]),
      );
      const current = new Map(found.filter(Boolean).map((file) => [file.name, file]));
      for (const [name, etag] of known)
        if (current.get(name)?.etag !== etag) sql.exec("DELETE FROM files WHERE name = ?", name);
      for (const { name, bytes, etag } of current.values())
        if (known.get(name) !== etag)
          sql.exec("INSERT INTO files VALUES (?, ?, ?, ?)", crypto.randomUUID(), name, bytes, etag);
    },
    // The path in the guest names no other upload, whatever the client calls it.
    async upload({ name, bytes }) {
      if (!this.allow(bytes)) return null;
      const path = `in/${crypto.randomUUID()}/${name}`;
      return { path: `/files/${path}`, ...(await issue({ key: prefix + path, bytes })) };
    },
    async download(file) {
      const [row] = sql.exec("SELECT name, bytes, etag FROM files WHERE id = ?", file).toArray();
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
