import assert from "node:assert/strict";
import { test } from "node:test";
import { taskFiles } from "./files.mjs";
import { sqlite } from "./test-storage.mjs";

const prefix = "tasks/one/";

function setup(t) {
  const { sql } = sqlite(t).open();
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
  return { objects, store, files: taskFiles({ sql, bucket, prefix }) };
}

test("only files that the bucket has in the same size are listed", async (t) => {
  const { files, store } = setup(t);
  store("receipt.pdf", 9, "a");
  store("placeholder.bin", 0, "b");
  await files.record([
    { name: "receipt.pdf", bytes: 9 },
    { name: "placeholder.bin", bytes: 7 },
    { name: "missing.bin", bytes: 1 },
    { name: "a\\b", bytes: 1 },
  ]);
  const [first, ...others] = files.list();
  assert.deepEqual([first.name, first.bytes, others], ["receipt.pdf", 9, []]);

  // The same version keeps its ID. Another one under the same name does not.
  store("empty.txt", 0, "c");
  const reported = [
    { name: "receipt.pdf", bytes: 9 },
    { name: "empty.txt", bytes: 0 },
  ];
  await Promise.all([files.record(reported), files.record(reported)]);
  assert.deepEqual(files.list()[0], first);
  assert.equal(files.list().length, 2);
  store("receipt.pdf", 9, "d");
  await files.record(reported);
  const changed = files.list().find(({ name }) => name === "receipt.pdf");
  assert.notEqual(changed.file, first.file);
  await files.record([]);
  assert.deepEqual(files.list(), []);
});

test("a task has a limited amount to write", (t) => {
  const { files } = setup(t);
  const gigabyte = 1024 ** 3;
  assert.equal(files.allow(20 * gigabyte), true);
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
