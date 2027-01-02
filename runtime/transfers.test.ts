import assert from "node:assert/strict";
import { test } from "vitest";
import { sqlite } from "./test-storage.ts";
import { transfer, transferLinks } from "./transfers.ts";

const minute = 60_000;

function setup(t) {
  const db = sqlite(t);
  const state = { at: 100, alarm: null };
  const setAlarm = async (at: number) => {
    state.alarm = at;
  };
  const links = transferLinks(
    { sql: db.open().sql, setAlarm } as unknown as DurableObjectStorage,
    () => state.at,
  );
  const objects = new Map<string, { body: string; size?: number; etag?: string }>();
  objects.set("tasks/one/out/a", { body: "synthetic", size: 9, etag: "v1" });
  const bucket = {
    async get(key: string, { onlyIf }) {
      const object = objects.get(key);
      return object?.etag === onlyIf.etagMatches ? object : (object && { size: 9 }) || null;
    },
    async put(key: string, body: BodyInit, { onlyIf }) {
      assert.deepEqual(onlyIf, { etagDoesNotMatch: "*" });
      if (objects.has(key)) return null;
      objects.set(key, { body: await new Response(body).text() });
      return {};
    },
  } as unknown as Pick<R2Bucket, "get" | "put">;
  const send = async (link: string, method = "GET", body?: string) => {
    const answer = await transfer(
      new Request(`https://files.example.test/${link}`, {
        method,
        body,
        headers: body === undefined ? {} : { "content-length": String(body.length) },
      }),
      { bucket, find: links.find },
    );
    assert.equal(answer.headers.get("cache-control"), "no-store");
    assert.equal(answer.headers.get("x-content-type-options"), "nosniff");
    return answer;
  };
  return { bucket, db, links, objects, send, state };
}

test("a download link gives one version of one file for ten minutes", async (t) => {
  const { db, links, objects, send, state } = setup(t);
  const file = { key: "tasks/one/out/a", bytes: 9, etag: "v1" };
  const { link, expires } = await links.issue(file);
  assert.equal(expires, 100 + 10 * minute);
  assert.match(link, /^[0-9a-f]{64}$/u);
  assert(!JSON.stringify(db.read("SELECT * FROM links")).includes(link));
  assert.equal(await (await send(link)).text(), "synthetic");
  // A broken transfer can be repeated.
  assert.equal((await send(link)).status, 200);
  assert.equal((await send(link, "PUT", "synthetic")).status, 405);
  assert.equal((await send(link.slice(1))).status, 404);
  assert.equal((await send("0".repeat(64))).status, 404);
  objects.get(file.key).etag = "v2";
  assert.equal((await send(link)).status, 404);
  objects.get(file.key).etag = "v1";
  state.at = expires;
  assert.equal((await send(link)).status, 404);
  await links.issue(file);
  assert.equal(db.read("SELECT * FROM links").length, 1);
  state.at = state.alarm;
  links.expire();
  assert.equal(db.read("SELECT * FROM links").length, 0);
});

test("an upload link takes one file of the announced size", async (t) => {
  const { links, objects, send } = setup(t);
  const { link } = await links.issue({ key: "tasks/one/in/b", bytes: 3 });
  assert.equal((await send(link)).status, 405);
  assert.equal((await send(link, "PUT", "1234")).status, 400);
  assert.equal((await send(link, "PUT")).status, 400);
  assert.equal((await send(link, "PUT", "123")).status, 201);
  assert.equal((await send(link, "PUT", "456")).status, 409);
  assert.equal(objects.get("tasks/one/in/b").body, "123");
});
