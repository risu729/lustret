import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { createRequire, stripTypeScriptTypes } from "node:module";
import { Miniflare, Log, LogLevel } from "miniflare";

const info = (row) => console.log(JSON.stringify(row));
assert.equal(process.cwd(), "/work");
assert(process.getuid() > 0 && process.env.TRIAL_PARENT_NETWORK);
assert.notEqual(readlinkSync("/proc/self/ns/net"), process.env.TRIAL_PARENT_NETWORK);
assert.deepEqual(
  readFileSync("/proc/net/dev", "utf8")
    .trim()
    .split("\n")
    .slice(2)
    .map((line) => line.split(":")[0].trim()),
  ["lo"],
);
assert.equal(readFileSync("/proc/net/route", "utf8").trim().split("\n").length, 1);
const local = createRequire(import.meta.url);
const deps = createRequire(local.resolve("miniflare"));
const sha = (data) => createHash("sha256").update(data).digest("hex");
// workerd takes JavaScript only.
const plain = (name, text) => (name.endsWith(".ts") ? stripTypeScriptTypes(text) : text);
const esm = (name) => ({
  type: "esm",
  contents: plain(name, readFileSync("/" + name, "utf8")),
});
// The launcher mounts only this fixture and the three product modules read-only.
const modules = Object.fromEntries(
  ["worker.mjs", "runtime/managed-package.mjs", "runtime/guest.mjs", "managed/receipt.ts"].map(
    (k) => [k, esm(k)],
  ),
);
info({
  node: process.version,
  miniflare: local("miniflare/package.json").version,
  bundledWorkerd: deps("workerd/package.json").version,
  directWorkerd: local("workerd/package.json").version,
  source: sha(modules["runtime/managed-package.mjs"].contents),
  guest: sha(modules["runtime/guest.mjs"].contents),
  receipt: sha(modules["managed/receipt.ts"].contents),
});
function asset(dir, size) {
  mkdirSync(dir);
  const bytes = Buffer.alloc(size);
  for (let i = 0; i < size; i++) bytes[i] = (37 * i + 11 * (i >>> 8) + 123) & 255;
  writeFileSync(dir + "/pateat-managed.crx", bytes);
  return { version: "1.2.3", id: "abcdefghijklmnop".repeat(2), sha256: sha(bytes), size };
}
const normal = asset("full", 1024 * 1024 + 217);
mkdirSync("empty");
let outbound = 0,
  blocked = 0,
  exercises = 0;
async function run(date, dir, cases, release = normal) {
  const mf = new Miniflare({
    host: "127.0.0.1",
    port: 0,
    cf: false,
    log: new Log(LogLevel.ERROR),
    telemetry: { enabled: false },
    resourcePersistencePath: "/work/" + date + "-" + dir,
    workers: [
      {
        config: {
          name: "trial",
          compatibilityDate: date,
          compatibilityFlags: [],
          manifest: { mainModule: "worker.mjs", modules },
          assets: {
            directory: "/work/" + dir,
            hasUserWorker: true,
            runWorkerFirst: true,
            htmlHandling: "none",
            notFoundHandling: "none",
          },
          env: { ASSETS: { type: "assets" } },
        },
        dev: {
          outboundService: {
            type: "fetcher",
            handler: () => {
              outbound++;
              throw Error("Outbound denied");
            },
          },
        },
      },
    ],
  });
  try {
    assert.equal((await mf.ready).hostname, "127.0.0.1");
    const probes = [
      ["GET", { accept: "*/*" }],
      ["GET", { accept: "text/html", "sec-fetch-mode": "navigate" }],
      ["HEAD", {}],
    ];
    await Promise.all(
      probes.map(async ([method, headers]) => {
        const response = await mf.dispatchFetch("http://127.0.0.1/pateat-managed.crx", {
          method,
          headers,
        });
        assert.equal(response.status, 404);
        assert.equal(response.headers.get("x-probe"), "blocked");
        await response.body?.cancel();
      }),
    );
    blocked += probes.length;
    // Keep each stream and its cancellation local to one request at a time.
    const observations = await Array.fromAsync(cases, async (mode) => {
      const response = await mf.dispatchFetch("http://127.0.0.1/trial/" + mode, {
        method: "POST",
        body: JSON.stringify(release),
      });
      assert.equal(response.status, 200);
      const row = await response.json();
      verify(mode, row, release.size);
      return { date, dir, mode, ...row };
    });
    observations.forEach(info);
    exercises += observations.length;
  } finally {
    await mf.dispose();
  }
}
function verify(mode, row, size) {
  if (mode === "supervisor") {
    assert.deepEqual(row, { valid: true, calls: 1, interrupted: true });
    return;
  }
  if (mode === "meta") {
    assert(row.signal && row.resolvers);
    for (const flag of [
      "streams_enable_constructors",
      "writable_stream_spec_compliant_writer",
      "enable_request_signal",
    ])
      assert.equal(row.effective[flag], true);
    return;
  }
  assert(row.valid && row.exact && !row.locked && !row.assetLocked);
  assert.equal(row.checks, Number(mode !== "expired"));
  if (mode === "direct") {
    assert(row.accepted && !row.genericError && row.digestMatches && !row.interrupted);
    assert.equal(row.installs, 1);
    assert.equal(row.bytes, size);
    assert.equal(row.eof, 1);
    assert.equal(row.streamAborts, 0);
    return;
  }
  const role = mode === "role-check" || mode === "role-install";
  const setpriv = mode === "setpriv-check" || mode === "setpriv-install";
  if (role || setpriv) assert.equal(row.injectedExit, role ? 2 : 127);
  const fetched = !["expired", "hit", "refuse-check", "role-check", "setpriv-check"].includes(mode);
  const installed = fetched && !["abort-asset", "missing"].includes(mode);
  assert.equal(row.fetched, Number(fetched));
  assert.equal(row.status, mode === "missing" ? 404 : fetched ? 200 : 0);
  assert.equal(row.installs, Number(installed));
  const accepted = ["exact", "hit"].includes(mode);
  assert.equal(row.accepted, accepted);
  assert.equal(row.genericError, !accepted);
  assert.equal(row.interrupted, !accepted && mode !== "expired");
  if (fetched && mode !== "missing") {
    assert.equal(row.type, "application/x-chrome-extension");
    assert.equal(row.encoding, null);
    assert.equal(row.length, null);
  }
  const complete = ["exact", "wrong-digest", "refuse-exit"].includes(mode);
  assert.equal(row.eof, Number(complete));
  if (mode === "role-install" || mode === "setpriv-install") {
    assert.equal(row.bytes, 0);
    assert.equal(row.writes, 0);
    assert.equal(row.streamAborts, 1);
    return;
  }
  assert.equal(
    row.streamAborts,
    Number(["abort-first", "abort-final", "oversize", "short"].includes(mode)),
  );
  if (complete) assert.equal(row.digestMatches, mode !== "wrong-digest");
  if (!installed || mode === "refuse-write") assert.equal(row.bytes, 0);
  else if (mode === "abort-first") assert(row.writes === 1 && row.bytes > 0 && row.bytes < size);
  else if (mode === "oversize") assert(row.bytes < size);
  else assert.equal(row.bytes, size);
  if (mode === "exact" && size > 1024 * 1024) assert(row.writes > 1);
}
const cases = [
  "meta",
  "supervisor",
  "role-check",
  "setpriv-check",
  "role-install",
  "setpriv-install",
  "direct",
  "exact",
  "hit",
  "refuse-check",
  "expired",
  "short",
  "oversize",
  "wrong-digest",
  "refuse-exit",
  "refuse-write",
  "abort-asset",
  "abort-first",
  "abort-final",
];
async function profile(date, binary) {
  process.env.MINIFLARE_WORKERD_PATH = binary;
  const engine = execFileSync(binary, ["--version"], { encoding: "utf8" }).trim();
  assert.match(engine, /^workerd [0-9-]+\nv8 [0-9.]+$/u);
  info({ date, engine, explicitFlags: [], workerFirst: true });
  await run(date, "full", cases);
  await run(date, "empty", ["missing"]);
}
// Miniflare selects the workerd binary from the process environment.
await profile("2026-12-15", deps("workerd").default);
await profile("2026-12-17", "/node_modules/workerd/bin/workerd");
await run("2026-12-17", "maximum", ["exact"], asset("maximum", 25 * 1024 * 1024));
assert.equal(outbound, 0);
assert.equal(blocked, 15);
assert.equal(exercises, 41);
info({ exercises, blocked, outbound });
