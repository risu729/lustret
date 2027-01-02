import assert from "node:assert/strict";
import { test } from "vitest";
import { taskFiles, valid } from "./files.ts";
import { sqlite } from "./test-storage.ts";
import { taskTables } from "./task-tables.ts";

const prefix = "tasks/one/";

const issue = async ({ key }) => ({ url: key });
function setup(t) {
  const { sql } = sqlite(t, taskTables).open();
  const objects = new Map();
  const bucket = {
    head: async (key) => objects.get(key) ?? null,
    async list(options) {
      const found = [...objects.keys()].filter((key) => key.startsWith(options.prefix));
      return { objects: found.slice(0, 2).map((key) => ({ key })), truncated: found.length > 2 };
    },
    delete: async (keys) => keys.forEach((key) => objects.delete(key)),
  };
  const store = (name, size, etag) => objects.set(`${prefix}out/${name}`, { size, etag });
  return {
    objects,
    store,
    files: taskFiles({ sql, bucket, prefix, issue } as unknown as Parameters<typeof taskFiles>[0]),
  };
}

const named = (name, bytes, etag) => ({ name, bytes, etag });

test("only files that the bucket has in the same version are listed", async (t) => {
  const { files, store } = setup(t);
  store("receipt.pdf", 9, "a");
  store("other.bin", 0, "b");
  await files.record([
    named("receipt.pdf", 9, "a"),
    named("other.bin", 7, "b"),
    named("other.bin", 0, "c"),
    named("missing.bin", 1, "d"),
    named("a\\b", 1, "e"),
  ]);
  const [first, ...others] = files.list();
  assert.deepEqual([first.name, first.bytes, others], ["receipt.pdf", 9, []]);

  // The same version keeps its ID. Another one under the same name does not.
  store("empty.txt", 0, "c");
  const reported = [named("receipt.pdf", 9, "a"), named("empty.txt", 0, "c")];
  await Promise.all([files.record(reported), files.record(reported)]);
  assert.deepEqual(files.list()[0], first);
  assert.equal(files.list().length, 2);
  store("receipt.pdf", 9, "d");
  await files.record([named("receipt.pdf", 9, "d")]);
  const changed = files.list().find(({ name }) => name === "receipt.pdf");
  assert.notEqual(changed.file, first.file);
  // A new browser does not have the earlier files yet. Only what it had can go.
  await files.record([]);
  assert.equal(files.list().length, 2);
  await files.record([], ["receipt.pdf"]);
  assert.deepEqual(
    files.list().map(({ name }) => name),
    ["empty.txt"],
  );
});

test("a browser of the task should find every upload and every listed file", async (t) => {
  const { files, store } = setup(t);
  assert.deepEqual(files.wanted(), []);
  store("結果.pdf", 9, "a");
  await files.record([named("結果.pdf", 9, "a")]);
  const { path, url } = await files.upload({ name: "a b.txt", bytes: 3 });
  assert.match(path, /^\/files\/in\/[0-9a-f-]{36}\/a b\.txt$/u);
  assert.equal(url, `tasks/one${path.slice("/files".length)}`);
  assert.deepEqual(files.wanted(), [path.slice("/files/".length), "out/結果.pdf"]);
  assert.equal(await files.upload({ name: "b", bytes: 20 * 1024 ** 3 }), null);
  assert.equal(files.wanted().length, 2);
});

test("a name must fit on the disk of the browser", () => {
  // A letter of these needs three bytes there.
  const names = ["a", "請求 1.txt", ".a", "a".repeat(255), "結".repeat(85)];
  for (const name of names) assert(valid(name), name);
  const wrong = [
    "",
    ".",
    "..",
    "a/b",
    "a\\b",
    "a\u0001",
    "\ud800",
    "a".repeat(256),
    "結".repeat(86),
  ];
  for (const name of wrong) assert(!valid(name), name);
});

test("a task has a limited amount to write", (t) => {
  const { files } = setup(t);
  const gigabyte = 1024 ** 3;
  assert.equal(files.fits(20 * gigabyte), true);
  assert.equal(files.allow(20 * gigabyte), true);
  assert.equal(files.fits(1), false);
  assert.equal(files.allow(1), false);
  assert.equal(files.allow(0), true);
});

test("clearing deletes the files of this task only", async (t) => {
  const { files, objects, store } = setup(t);
  for (const name of ["a", "b", "c"]) store(name, 1, name);
  objects.set("tasks/one2/out/a", { size: 1, etag: "a" });
  assert.equal(await files.clear(), false);
  assert.equal(await files.clear(), true);
  assert.deepEqual([...objects.keys()], ["tasks/one2/out/a"]);
});
