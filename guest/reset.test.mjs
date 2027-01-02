import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "vitest";

const source = await readFile(new URL("supervisor/src/reset.js", import.meta.url), "utf8");
const library = 'import("chrome://resources/js/cr.js")';
assert.equal(source.split(library).length, 2);

// Chrome's settings page with these lists of sites, one for each time that the script
// asks. The last one stays. silent leaves out the event with the stored data.
function page(lists, { silent = false } = {}) {
  const sent = [];
  const listeners = new Map();
  let asked = 0;
  const resources = {
    addWebUiListener(name, heard) {
      const key = Symbol(name);
      listeners.set(key, heard);
      return key;
    },
    removeWebUiListener: (key) => assert(listeners.delete(key)),
    async sendWithPromise(name) {
      assert.equal(name, "getAllSites");
      const sites = lists[Math.min(asked, lists.length - 1)];
      asked += 1;
      if (!silent) setImmediate(() => listeners.forEach((heard) => heard(sites)));
      return [];
    },
  };
  const scope = {};
  const script = source.replace(library, "Promise.resolve(resources)");
  new Function("globalThis", "chrome", "resources", script)(
    scope,
    { send: (name, args) => sent.push([name, ...args]) },
    resources,
  );
  const clear = (limits) =>
    scope.clearSite("example.test", { patience: 50, limit: 500, ...limits });
  return { clear, sent, listeners };
}

const site = (etldPlus1, origins, numCookies = 1) => ({
  etldPlus1,
  groupingKey: `key of ${etldPlus1}`,
  numCookies,
  origins: origins.map((origin) => ({ origin, usage: numCookies, isPartitioned: false })),
});
const other = site("other.test", ["https://other.test/"]);

test("deletes one site", async () => {
  const own = site("example.test", ["https://example.test/", "https://a.example.test/"]);
  const { clear, sent, listeners } = page([[own, other], [own, other], [other]]);
  assert.equal(await clear({ patience: 400 }), true);
  assert.deepEqual(sent, [
    ["clearSiteGroupDataAndCookies", "key of example.test"],
    ["setOriginPermissions", "https://example.test/", null, "default"],
    ["setOriginPermissions", "https://a.example.test/", null, "default"],
  ]);
  assert.equal(listeners.size, 0);
});

// As Chrome lists the browse extension in every browser of Lustret.
test("leaves extensions alone", async () => {
  const extension = site(undefined, ["chrome-extension://synthetic/"], 0);
  const own = site("example.test", ["https://example.test/"]);
  const { clear, sent } = page([[extension, own], [extension]]);
  assert.equal(await clear(), true);
  assert.deepEqual(sent, [
    ["clearSiteGroupDataAndCookies", "key of example.test"],
    ["setOriginPermissions", "https://example.test/", null, "default"],
  ]);
});

test("also deletes what belongs to the name with the root's dot", async () => {
  const own = [
    site("example.test", ["https://example.test/"]),
    site("example.test.", ["https://a.example.test./"]),
  ];
  const { clear, sent } = page([own, []]);
  assert.equal(await clear(), true);
  const keys = sent.filter(([name]) => name === "clearSiteGroupDataAndCookies");
  assert.deepEqual(
    keys.map(([, key]) => key),
    ["key of example.test", "key of example.test."],
  );
});

test("deletes nothing if Chrome splits the domain", async () => {
  const { clear, sent } = page([[site("a.example.test", ["https://a.example.test/"])]]);
  assert.equal(await clear(), false);
  assert.deepEqual(sent, []);
});

test("is not stopped by an origin that is no address", async () => {
  const { clear } = page([[site("odd", ["no address"]), other]]);
  assert.equal(await clear(), true);
});

test("reports data that stays", async () => {
  const { clear } = page([[site("example.test", ["https://example.test/"])]]);
  assert.equal(await clear(), false);
});

test("answers although Chrome never tells what it stores", { timeout: 5000 }, async () => {
  const { clear, sent } = page([[other]], { silent: true });
  assert.equal(await clear({ limit: 50 }), false);
  assert.deepEqual(sent, []);
});
