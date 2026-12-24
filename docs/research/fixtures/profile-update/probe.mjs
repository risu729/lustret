// Move one synthetic login between Chrome versions and copies of a profile.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, X509Certificate } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { launch } from "../chrome.mjs";

const executables = process.argv.slice(2);
assert.equal(executables.length, 3, "Usage: probe.mjs OLD CURRENT NEW");
const scratch = mkdtempSync(join(tmpdir(), "profile-update-"));

const certificate = join(scratch, "cert.pem");
const secret = join(scratch, "key.pem");
execFileSync(
  "openssl",
  `req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 2 -subj /CN=shop.test
   -addext subjectAltName=DNS:shop.test,DNS:frame.test -keyout ${secret} -out ${certificate}`.split(
    /\s+/u,
  ),
  { stdio: "ignore" },
);
const { publicKey } = new X509Certificate(readFileSync(certificate));
const key = createHash("sha256")
  .update(publicKey.export({ type: "spki", format: "der" }))
  .digest("base64");

// The server knows the sessions that it has started. A copied value is enough.
const sessions = new Set();
const server = createServer(
  { cert: readFileSync(certificate), key: readFileSync(secret) },
  (request, response) => {
    const url = new URL(request.url, `https://${request.headers.host}`);
    if (url.pathname === "/worker.js") {
      response.setHeader("content-type", "text/javascript");
      response.end("self.addEventListener('fetch', () => {});");
      return;
    }
    const sent = Object.fromEntries(
      (request.headers.cookie ?? "").split("; ").map((pair) => pair.split("=")),
    );
    if (url.pathname === "/whoami") {
      const { login, short, part } = sent;
      response.end(JSON.stringify([login, short, part].map((value) => sessions.has(value))));
      return;
    }
    if (url.pathname === "/login") {
      const [login, short, part] = Array.from({ length: 3 }, () => randomBytes(16).toString("hex"));
      for (const value of [login, short, part]) sessions.add(value);
      const common = "Path=/; Secure; HttpOnly";
      response.setHeader(
        "set-cookie",
        url.hostname === "shop.test"
          ? [`login=${login}; Max-Age=9000; ${common}`, `short=${short}; ${common}`]
          : [`part=${part}; Max-Age=9000; ${common}; SameSite=None; Partitioned`],
      );
    }
    const asked = url.searchParams.get("inner");
    const inner = ["/", "/login"].find((path) => path === asked);
    response.setHeader("content-type", "text/html");
    response.end(
      inner
        ? `<iframe src="https://frame.test:${server.address().port}${inner}"></iframe>`
        : "<title>Synthetic</title>",
    );
  },
);
await new Promise((resolve) => {
  server.listen(0, "127.0.0.1", resolve);
});
const origin = `https://shop.test:${server.address().port}`;

async function seed() {
  localStorage.setItem("marker", "1");
  await new Promise((resolve, reject) => {
    const opening = indexedDB.open("marker", 1);
    opening.addEventListener("upgradeneeded", () =>
      opening.result.createObjectStore("rows").put("1", "marker"),
    );
    opening.addEventListener("error", reject);
    opening.addEventListener("success", () => {
      opening.result.close();
      resolve();
    });
  });
  const cache = await caches.open("marker");
  await cache.put("/marker", new Response("1"));
  await navigator.serviceWorker.register("/worker.js");
  await navigator.serviceWorker.ready;
}
async function read() {
  const reply = await fetch("/whoami", { cache: "no-store" });
  const [login, short, part] = await reply.json();
  const indexed = await new Promise((resolve) => {
    const opening = indexedDB.open("marker", 1);
    // A missing database is created empty here.
    opening.addEventListener("upgradeneeded", () => opening.result.createObjectStore("rows"));
    opening.addEventListener("error", () => resolve(false));
    opening.addEventListener("success", () => {
      const get = opening.result.transaction("rows").objectStore("rows").get("marker");
      get.addEventListener("success", () => {
        opening.result.close();
        resolve(get.result === "1");
      });
    });
  });
  const cached = await caches.match("/marker");
  const workers = await navigator.serviceWorker.getRegistrations();
  const { state } = await navigator.permissions.query({ name: "geolocation" });
  return {
    login,
    short,
    part,
    local: localStorage.getItem("marker") === "1",
    indexed,
    cache: (await cached?.text()) === "1",
    worker: workers.length === 1,
    allowed: state === "granted",
  };
}

const fresh = () => mkdtempSync(join(scratch, "profile-"));
// Every site is synthetic and on loopback. No other name resolves.
const flags = [
  "--no-proxy-server",
  "--host-resolver-rules=MAP *.test 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
];
async function signIn(executable, profile) {
  const chrome = await launch(executable, profile, { key, flags });
  const shop = await chrome.open(`${origin}/login?inner=/login`);
  await shop.evaluate(seed);
  await shop.evaluateFrame(seed);
  const settings = await chrome.open("chrome://settings/content/all");
  await settings.evaluate(
    `() => chrome.send("setOriginPermissions", ["${origin}", "location", "allow"])`,
  );
  const version = await chrome.version();
  return { chrome, version };
}
async function check(executable, profile) {
  const chrome = await launch(executable, profile, { key, flags });
  const page = await chrome.open(`${origin}/?inner=/`);
  const { short, part: _, ...top } = await page.evaluate(read);
  const inner = await page.evaluateFrame(read);
  await chrome.close();
  return { ...top, short, part: inner.part, partLocal: inner.local, partIndexed: inner.indexed };
}
const copy = (from) => {
  const to = fresh();
  cpSync(from, to, { recursive: true, verbatimSymlinks: true });
  return to;
};
const only = (from, paths) => {
  const to = fresh();
  for (const path of paths)
    if (existsSync(join(from, path)))
      cpSync(join(from, path), join(to, path), { recursive: true, verbatimSymlinks: true });
  return to;
};
// Print what is missing and fail if that differs from the record. NULL accepts
// everything.
function report(name, row, expected = ["short"]) {
  const missing = Object.keys(row).filter((field) => !row[field]);
  console.log(name.padEnd(44), missing.join(", ") || "nothing");
  if (expected) assert.deepEqual(missing, expected, name);
}
const cookieFile = (profile) =>
  ["Default/Cookies", "Default/Network/Cookies"]
    .map((name) => join(profile, name))
    .find(existsSync);
// Which key protects the cookies on disk?
function protection(profile) {
  const path = cookieFile(profile);
  const database = new DatabaseSync(path, { readOnly: true });
  const rows = database.prepare("SELECT name, encrypted_value AS sealed FROM cookies").all();
  const [{ value: schema }] = database.prepare("SELECT value FROM meta WHERE key='version'").all();
  database.close();
  return `schema ${schema}, ${rows
    .map(({ name, sealed }) => `${name} ${Buffer.from(sealed.subarray(0, 3)).toString("latin1")}`)
    .join(", ")}`;
}

const cookies = ["Local State", "Default/Cookies", "Default/Network/Cookies"];
const sites = [
  ...cookies,
  "Default/Preferences",
  "Default/Secure Preferences",
  "Default/Local Storage",
  "Default/IndexedDB",
  "Default/Service Worker",
  "Default/WebStorage",
  "Default/shared_proto_db",
];

try {
  const [old, current, next] = executables;
  const base = fresh();
  const seeded = await signIn(old, base);
  await seeded.chrome.close();
  console.log(`Seeded with ${seeded.version}`, protection(base));

  console.log("\nMissing after opening a full copy of the seeded profile");
  const opened = {};
  for (const [name, executable] of [
    ["old", old],
    ["current", current],
    ["next", next],
  ]) {
    const profile = copy(base);
    opened[name] = profile;
    // oxlint-disable-next-line no-await-in-loop -- One browser at a time.
    report(`opened with ${name}`, await check(executable, profile));
    console.log(" ", protection(profile));
  }
  report("old, then current, then next", await check(next, copy(opened.current)));
  console.log("\nMissing after going back to an older version");
  report("next, then current", await check(current, copy(opened.next)));
  report("next, then old", await check(old, copy(opened.next)));
  report("current, then old", await check(old, copy(opened.current)));

  console.log("\nMissing after opening a part of the profile with current");
  const cookiesOnly = [
    "local",
    "indexed",
    "cache",
    "worker",
    "allowed",
    "short",
    "partLocal",
    "partIndexed",
  ];
  report("cookies", await check(current, only(base, cookies)), cookiesOnly);
  report(
    "cookies without Local State",
    await check(current, only(base, cookies.slice(1))),
    cookiesOnly,
  );
  report("site data", await check(current, only(base, sites)));

  console.log("\nKilled right after the login");
  const crashed = fresh();
  const { chrome } = await signIn(old, crashed);
  await chrome.kill();
  const lock = join(crashed, "SingletonLock");
  console.log("  lock left behind", lstatSync(lock).isSymbolicLink());
  for (const name of ["SingletonLock", "SingletonSocket", "SingletonCookie"])
    rmSync(join(crashed, name), { force: true });
  // This depends on what Chrome had written by then, so it differs between runs.
  report("opened with current", await check(current, crashed), null);

  // A login made in a damaged profile shows whether that profile still saves.
  async function damaged(name, change) {
    const profile = copy(base);
    change(cookieFile(profile));
    report(`${name}, opened with current`, await check(current, profile), [
      "login",
      "short",
      "part",
    ]);
    const { chrome: again } = await signIn(current, profile);
    await again.close();
    report("  after a new login and a restart", await check(current, profile));
  }
  console.log("\nDamaged cookie database");
  await damaged("schema from a later Chrome", (path) => {
    const database = new DatabaseSync(path);
    database.exec("UPDATE meta SET value='99' WHERE key IN ('version', 'last_compatible_version')");
    database.close();
  });
  await damaged("overwritten with zeros", (path) => {
    writeFileSync(path, Buffer.alloc(statSync(path).size));
  });
} finally {
  server.closeAllConnections();
  server.close();
  rmSync(scratch, { recursive: true, force: true });
}
console.log("PASS");
