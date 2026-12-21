import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// The control tables use unquoted cells and reserve blanks for missing values.
function table(name, size) {
  const url = new URL(`../data/controls/${name}.csv`, import.meta.url);
  const [header, ...rows] = readFileSync(url, "utf8").trimEnd().split(/\r?\n/u);
  const fields = header.split(",");
  assert.equal(new Set(fields).size, fields.length);
  assert.equal(rows.length, size, name);
  return rows.map((row) => {
    assert.doesNotMatch(row, /["\r]/u);
    const cells = row.split(",");
    assert.equal(cells.length, fields.length);
    return Object.fromEntries(
      fields.map((field, i) => {
        const cell = cells[i];
        if (!cell) return [field, null];
        return [field, /^\d+(?:\.\d+)?$/u.test(cell) ? Number(cell) : cell];
      }),
    );
  });
}

function median(values) {
  assert.ok(values.length && values.every(Number.isFinite));
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return Math.round((sorted[middle] + sorted[Math.floor((sorted.length - 1) / 2)]) * 50) / 100;
}

test("Alternate routes in four batches and drop only their first pair", () => {
  const relay = table("relay", 246);
  assert.deepEqual(
    relay.filter((r) => r.policy === "default_off").map((r) => r.result),
    ["ok", "ok", "ok", "ok", "timeout", "ok"],
  );
  for (const [policy, workload, wins, publicMs, interceptMs] of [
    ["default", "echo", 18, 87.6, 11.5],
    ["durable_object", "echo", 18, 60.15, 8.75],
    ["default", "tunnel", 15, 2101.85, 1981],
    ["durable_object", "tunnel", 9, 842.15, 885.2],
    ["durable_object", "network", 15, 288.5, 184.7],
  ]) {
    const rows = relay.filter((r) => r.policy === policy && r.workload === workload);
    assert.equal(rows.length, 48);
    const field = workload === "echo" ? "open_ms" : "complete_ms";
    const pairs = [];
    for (let i = 0; i < 48; i += 2) {
      const a = rows[i];
      const b = rows[i + 1];
      const pair = ((i / 2) % 6) + 1;
      const batch = Math.floor(i / 12) + 1;
      assert.deepEqual(
        [a.batch, a.pair, a.order, b.batch, b.pair, b.order],
        [batch, pair, 1, batch, pair, 2],
      );
      const [outer, inner] = (pair + batch) % 2 ? [a, b] : [b, a];
      assert.deepEqual([outer.route, inner.route], ["public", "intercept"]);
      if (pair !== 1) pairs.push([outer[field], inner[field]]);
    }
    assert.equal(pairs.length, 20);
    assert.equal(median(pairs.map((p) => p[0])), publicMs);
    assert.equal(median(pairs.map((p) => p[1])), interceptMs);
    assert.equal(pairs.filter(([outer, inner]) => outer > inner).length, wins);
    if (policy === "durable_object" && workload === "tunnel")
      assert.equal(median(pairs.map(([outer, inner]) => outer - inner)), -0.75);
  }
});

test("Keep body-reading, forwarding and feature trials separate", () => {
  const records = table("expect", 218);
  for (const r of records) {
    assert.equal(r.final_status, r.mode === "reject" ? 403 : 200);
    assert.equal(r.digest_match, r.mode === "reject" ? null : "yes");
    if (r.client === "node") {
      assert.equal(r.interim === "yes", r.interim_ms !== null);
      assert.equal(r.body_ms === null, r.mode === "reject");
      assert.equal(r.body_cause === "continue", r.interim === "yes");
    }
  }
  const read = records.filter((r) => r.test === "read");
  assert.equal(read.length, 156);
  assert.equal(read.filter((r) => r.final_status === 403).length, 26);
  for (const [runtime, scheme, expected] of [
    ["local", "http", [18.8, 15.05, 13.6]],
    ["local", "https", [24.15, 21.55, 20.3]],
    ["deployed", "http", [33.35, 1522.6, 10024.6]],
    ["deployed", "https", [39.3, 1527.35, 10027.2]],
  ]) {
    const common = read.filter(
      (r) =>
        r.runtime === runtime &&
        r.scheme === scheme &&
        (r.build === null || r.build === "1.20261213.1") &&
        r.compat_date !== "2026-12-15" &&
        r.mode !== "reject",
    );
    assert.equal(common.length, 20);
    assert.equal(common.filter((r) => r.interim === "yes").length, runtime === "local" ? 16 : 0);
    assert.deepEqual(
      [0, 1500, 10000].map((limit) =>
        median(common.filter((r) => r.limit_ms === limit).map((r) => r.final_ms)),
      ),
      expected,
    );
  }
  const forward = records.filter((r) => r.test === "forward");
  assert.equal(forward.length, 52);
  for (const row of forward.filter((r) => r.mode === "read")) {
    assert.equal(row.interim === "yes", row.runtime === "local" || row.path === "direct");
  }
  const probe = records.filter((r) => r.test === "probe");
  assert.equal(probe.length, 10);
  assert.equal(probe.filter((r) => r.mode === "read" && r.interim === "no").length, 6);
  const matches = table("features", 9).map(({ target, build, moduleUndefined, ...features }) => {
    assert.equal(moduleUndefined, "true");
    assert.equal(build === null, target !== "local");
    assert.equal(Object.keys(features).length, 11);
    return Object.values(features).filter((v) => v === "true").length;
  });
  assert.deepEqual(matches, [0, 1, 5, 6, 11, 11, 11, 11, 11]);
});

test("Separate file sync from transport waits", () => {
  const rows = table("mounts", 24);
  for (const r of rows) assert.ok(r.close_ms <= r.rename_ms && r.rename_ms <= r.visible_ms);
  const base = rows.filter((r) => r.transport === "intercept");
  assert.deepEqual(
    base.filter((r) => r.explicit_fsync === "yes").map((r) => r.close_ms),
    [846, 10567, 10452],
  );
  for (const [mount, visible] of [
    ["rclone", 2337],
    ["tigrisfs", 11258],
    ["tigrisfs-on-close", 11163],
  ]) {
    const regular = base.filter((r) => r.mount === mount && r.explicit_fsync === "no");
    assert.equal(regular.length, 3);
    assert.equal(median(regular.map((r) => r.visible_ms)), visible);
  }
  for (const [transport, expected, visible] of [
    ["silent", [10005, 10005, 10006], 12079],
    ["continue", [14, 13, 21], 1129],
  ]) {
    const controls = rows.filter((r) => r.transport === transport && r.bytes === 4194304);
    assert.deepEqual(
      controls.map((r) => r.body_read_ms),
      expected,
    );
    assert.equal(median(controls.map((r) => r.visible_ms)), visible);
  }
});

test("Lookup, transport reachability and client exit are separate observations", () => {
  const rows = table("egress", 26);
  for (const family of [4, 6]) {
    const checks = rows.filter((r) => r.family === family && r.condition === "wildcard-off");
    assert.deepEqual(
      checks.map((r) => r.lookup),
      ["answered", null],
    );
    for (const r of checks)
      assert.deepEqual([r.https_tcp, r.stun, r.http3], ["answered", "timeout", "timeout"]);
  }
  const tls = table("tls", 19);
  assert.deepEqual(
    tls.filter((r) => r.condition === "untrusted").map((r) => r.exit_code),
    [60, 0],
  );
  assert.deepEqual(
    tls.filter((r) => r.condition === "forced-quic").map((r) => r.target_error),
    Array(3).fill("quic-error"),
  );
});
