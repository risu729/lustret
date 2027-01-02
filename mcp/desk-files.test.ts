import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "vitest";
import { collect } from "./desk-files.ts";

const inner = "let a = 1;";
const source: Record<string, string> = {
  "/": `<script>${inner}</script><link href="a.css"><link href="data:,"><script src="./b/c.js">`,
  "/a.css": "a { src: url(./b/d.woff2) } b { src: url(data:,x) }",
  "/b/c.js": "1",
  "/b/d.woff2": "2",
};
const load = async (path: string) => {
  assert(Object.hasOwn(source, path), path);
  return Buffer.from(source[path] ?? "");
};

test("the files of the page have one address for every task", async () => {
  const { files, desk } = await collect("1.2.3", load);
  assert.deepEqual([...files.keys()].toSorted(), ["a.css", "b/c.js", "b/d.woff2", "index.html"]);
  assert.equal(
    files.get("index.html")?.toString(),
    `<script>${inner}</script><link href="/desk/1.2.3/a.css"><link href="data:,"><script src="/desk/1.2.3/b/c.js">`,
  );
  const digest = createHash("sha256").update(inner).digest("base64");
  assert.deepEqual(desk, { version: "1.2.3", inline: [`sha256-${digest}`] });
});

const page = (text: string) => async (path: string) => Buffer.from(path === "/" ? text : "");

test("a page that names a file outside or none is refused", async () => {
  await assert.rejects(collect("1.2.3", page('<a src="../../x.js"><a src="b.js">')), /Unexpected/u);
  await assert.rejects(collect("1.2.3", page("<p>")), /names no files/u);
});
