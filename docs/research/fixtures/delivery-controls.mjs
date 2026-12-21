import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// The tables use a restricted alphabet. Event lists are space-delimited.
function records(name, count) {
  const path = new URL("../data/delivery/" + name + ".csv", import.meta.url);
  const [header, ...lines] = readFileSync(path, "utf8").trimEnd().split("\n");
  const columns = header.split(",");
  assert.equal(lines.length, count, name);
  return lines.map((line) => {
    assert.match(line, /^[a-z0-9 .,\-_]+$/iu);
    const row = line.split(",");
    assert.equal(row.length, columns.length);
    return Object.fromEntries(columns.map((k, i) => [k, row[i]]));
  });
}

function median(rows, key) {
  const sorted = rows.map((row) => Number(row[key])).toSorted((a, b) => a - b);
  assert(sorted.every((n) => n > 0 && Number.isFinite(n)));
  const middle = Math.floor(sorted.length / 2);
  return (sorted[middle] + sorted[Math.floor((sorted.length - 1) / 2)]) / 2;
}

test("a build identity pairs once and a fresh browser process can reconnect", () => {
  const rows = records("pairing", 6);
  for (const trial of ["1", "2", "3"]) {
    const pair = rows.filter((row) => row.trial === trial);
    assert.deepEqual(
      pair.map((r) => [r.phase, r.pairedThisRun]),
      [
        ["install", "1"],
        ["restart", "0"],
      ],
    );
    for (const r of pair)
      assert.deepEqual(
        [r.version, r.protocol, r.originMatches, r.connected, r.signingKeyRemoved],
        ["0.5.1", "3", "1", "1", "1"],
      );
  }
});

test("changing keys, replacing the external installation and updating a native host have distinct effects", () => {
  const rows = records("rotation", 9);
  const calls = records("host", 12);
  for (const trial of ["1", "2", "3"]) {
    const cases = rows.filter((row) => row.trial === trial);
    assert.deepEqual(
      cases.map((r) => r.case),
      ["same-key", "replaced", "side-by-side"],
    );
    for (const row of cases) {
      const same = row.case === "same-key";
      assert.equal(row.oldIdSame, same ? "1" : "0");
      assert.equal(row.previousMarkerPresent, row.oldIdSame);
      assert.equal(row.oldPageAccessible, row.case === "side-by-side" ? "1" : "0");
      assert.equal(row.siteCookiePresent, "1");
      assert.equal(row.siteLocalStoragePresent, "1");
      assert(row.newMarks.split(" ").includes((same ? "update" : "install") + "-2.0.0"));
    }
    const checks = calls.filter((r) => r.trial === trial);
    assert.deepEqual(
      checks.map((r) => r.launch + r.caller),
      ["1A", "1B", "2A", "2B"],
    );
    for (const r of checks) {
      const allowed = (r.launch === "1") === (r.caller === "A");
      assert.deepEqual(
        [r.listed, r.originMatched, r.denied],
        allowed ? ["1", "1", "0"] : ["0", "0", "1"],
      );
    }
  }
});

test("both upgrade series distinguish the first launch from the next restart", () => {
  const rows = records("upgrade", 60);
  for (const [series, expected] of [
    ["initial", 652],
    ["repeat", 665],
  ]) {
    for (const mode of ["passive", "reload"]) {
      const arm = rows.filter((r) => r.series === series && r.mode === mode);
      for (const n of ["1", "2", "3", "4", "5"]) {
        const phases = arm.filter((r) => r.trial === n);
        assert.deepEqual(
          phases.map((r) => r.step),
          ["install", "upgrade", "restart"],
        );
        assert.deepEqual(
          phases.map((r) => r.version),
          ["1.0.0", mode === "reload" ? "2.0.0" : "", "2.0.0"],
        );
        for (const mark of ["install_1.0.0", "startup_1.0.0", "update_2.0.0"])
          assert(phases[2].evidence.split(" ").includes(mark));
      }
      if (mode === "reload")
        assert.equal(
          median(
            arm.filter((r) => r.step === "upgrade"),
            "ms",
          ),
          expected,
        );
    }
  }
});

test("anonymous asset timings include the redirect in time to first byte", () => {
  const rows = records("release", 7);
  for (const [i, row] of rows.entries()) {
    assert.deepEqual(
      [row.n, row.status, row.redirects, row.size],
      [String(i + 1), "200", "1", "5021447"],
    );
    assert(Number(row.first_ms) >= Number(row.redirect_ms));
    assert(Math.abs(Number(row.total_ms) - Number(row.first_ms) - Number(row.body_ms)) < 0.02);
  }
  assert.deepEqual(
    ["redirect_ms", "first_ms", "body_ms", "total_ms"].map((key) => median(rows, key)),
    [136.26, 283.13, 155.06, 452.59],
  );
});

test("each pair covers identical complete metadata, with alternating execution order", () => {
  const rows = records("catalog", 6);
  for (const [i, row] of rows.entries()) {
    assert.deepEqual(
      [row.pair, row.order, row.items, row.bytes, row.equal],
      [String(i + 1), String(1 - (i % 2)), "1024", "680961", "1"],
    );
    assert.deepEqual(
      [row.paged_opens, row.whole_opens, row.paged_processed, row.whole_processed],
      ["16", "1", row.items, row.items],
    );
  }
  assert.equal(median(rows, "paged_ms"), 2268);
  assert.equal(median(rows, "whole_ms"), 394.5);
});

test("the reference consumer respects the bound and never submits partial comparisons", () => {
  const rows = records("choices", 7);
  assert.deepEqual(
    rows.map((r) => [Number(r.size), Number(r.count)]),
    [
      [2, 2],
      [32, 32],
      [33, 33],
      [64, 2],
      [65, 2],
      [129, 2],
      [129, 32],
    ],
  );
  for (const r of rows) {
    const field = Number(r.count) > 32 ? 0 : Number(r.count);
    const messages = field === 0 ? "0" : "1";
    assert.equal(Number(r.catalog), Math.ceil(Number(r.size) / 64) * 2 * field);
    assert.equal(Number(r.field), field);
    assert.deepEqual(
      [r.received, r.messages, r.distinct, r.other, r.cleared],
      [r.field, messages, messages, "0", "1"],
    );
  }
  const stops = records("interruptions", 4);
  assert.deepEqual(
    stops.map((r) => r.reason),
    ["revoked", "snapshot", "navigation", "quarantine"],
  );
  for (const r of stops) assert.deepEqual([r.reads, r.messages], ["1", "0"]);
});
