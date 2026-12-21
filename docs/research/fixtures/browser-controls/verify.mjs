// Replay the synthetic measurements. Each CSV uses single-line, unquoted cells.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";

function table(name, count) {
  const url = new URL(`../../data/browser-controls/${name}.csv`, import.meta.url);
  const [header, ...rows] = readFileSync(url, "utf8").trimEnd().split(/\r?\n/u);
  const fields = header.split(",");
  assert.equal(new Set(fields).size, fields.length);
  assert.equal(rows.length, count, name);
  return rows.map((row) => {
    assert.doesNotMatch(row, /["\r]/u);
    const values = row.split(",");
    assert.equal(values.length, fields.length, name);
    return Object.fromEntries(
      fields.map((key, i) => {
        const value = values[i];
        if (value === "") return [key, null];
        if (/^\d+$/u.test(value)) return [key, Number(value)];
        return [key, value];
      }),
    );
  });
}

function median(values) {
  assert.equal(values.length, 3);
  return values.toSorted((a, b) => a - b)[1];
}

test("Cookie scope, other storage and restart across three sets of fresh profiles", () => {
  const records = table("storage", 57);
  const narrow = ["target", "targetHttpOnly", "targetPath", "targetSame"];
  const broad = [
    ...narrow,
    "targetDomain",
    "subtarget",
    "parent",
    "shared",
    "sharedSame",
    "sibling",
    "siblingSame",
    "targetEmbedded",
  ];
  const all = [...broad, "foreignElsewhere", "foreignOnSite", "unrelated"].toSorted();
  const states = ["cache", "cookie", "db", "local", "page", "session", "sw"];
  for (const run of [1, 2, 3]) {
    const batch = records.filter((r) => r.run === run);
    for (const [method, removed] of Object.entries({
      control: [],
      cookies: narrow,
      all: narrow,
      extension: broad,
    })) {
      const kept = all.filter((x) => !removed.includes(x)).join(" ");
      assert.deepEqual(batch.shift(), {
        run,
        method,
        scope: "cookies",
        seeded: all.join(" "),
        after: kept,
        restart: kept,
      });
    }
    for (const method of [
      "control",
      "cdp-cookies",
      "cdp-site",
      "extension-cookies",
      "extension-site",
    ]) {
      for (const scope of ["site", "otherPort", "otherHost"]) {
        let kept = states;
        if (method.endsWith("-site") && scope === "site") kept = ["cookie", "page"];
        if (method.endsWith("-cookies") && scope !== "otherHost")
          kept = states.filter((x) => x !== "cookie");
        const persistent = kept.filter((x) => x !== "session" && x !== "page");
        assert.deepEqual(batch.shift(), {
          run,
          method,
          scope,
          seeded: states.join(" "),
          after: kept.join(" "),
          restart: persistent.join(" "),
        });
      }
    }
  }
});

test("Five payload digests, nine three-tab batches and two additional traces", () => {
  const payloads = table("payloads", 5);
  const labels = ["direct", "button", "empty", "tiny", "large"];
  const sizes = [33554432, 65539, 0, 129, 8388645];
  const fills = [5, 6, 17, 18, 19];
  for (const [i, p] of payloads.entries()) {
    assert.deepEqual([p.label, p.size, p.fillByte], [labels[i], sizes[i], fills[i]]);
    assert.equal(
      p.sha256,
      createHash("sha256").update(Buffer.alloc(p.size, p.fillByte)).digest("hex"),
    );
  }
  const saves = table("saves", 11);
  const times = { blob: [1442, 1514, 1], attachment: [1176, 11168, 0], attribute: [982, 1056, 1] };
  for (const [mode, expected] of Object.entries(times)) {
    const lastEvents = [],
      lastReplies = [];
    let early = 0;
    for (const run of mode === "blob" ? [1, 2, 3] : [1, 2, 3, "trace"]) {
      const row = saves.shift();
      assert.deepEqual(
        [row.mode, row.run, row.uploads, row.gets, row.completions],
        [mode, run, 2, mode === "blob" ? 0 : 3, 3],
      );
      const events = [row.emptyMs, row.tinyMs, row.largeMs];
      const replies = [row.emptyReplyMs, row.tinyReplyMs, row.largeReplyMs];
      for (const t of [...events, ...replies])
        assert.ok(Number.isInteger(t) && t >= 0 && t <= row.wallMs);
      const offsets = events.map((t, i) => replies[i] - t);
      const trace = [row.via, row.requests, row.starts, row.commits, row.stops];
      if (run === "trace") {
        const n = mode === "attachment" ? 3 : 0;
        assert.deepEqual(trace, ["copy", n, n, 0, n]);
        assert.deepEqual(offsets, n === 3 ? [9874, 9924, 9814] : [73, 60, 47]);
      } else {
        assert.deepEqual(trace, [null, null, null, null, null]);
        lastEvents.push(Math.max(...events));
        lastReplies.push(Math.max(...replies));
        early += offsets.filter((t) => t < 0).length;
      }
    }
    assert.deepEqual([median(lastEvents), median(lastReplies), early], expected);
  }
});

test("45 calls, 18 verified attachments and five upstream navigation controls", () => {
  const rows = table("clicks", 45);
  const replies = {
    button: [688, 689, 168],
    navigation: [671, 669, 176],
    attribute: [570, 565, 218],
    attachment: [10589, 10556, 10148],
    empty: [10546, 10742, 10122],
  };
  for (const [index, arm] of ["default", "short", "unpaced"].entries()) {
    const group = rows.filter((row) => row.arm === arm);
    for (const run of [1, 2, 3]) {
      const calls = group.filter((row) => row.run === run);
      assert.deepEqual(
        calls.map((row) => row.position),
        [1, 2, 3, 4, 5],
      );
      assert.deepEqual(calls.map((row) => row.action).toSorted(), Object.keys(replies).toSorted());
    }
    for (const [action, expected] of Object.entries(replies)) {
      const calls = group.filter((row) => row.action === action);
      for (const row of calls) {
        const navigates = ["navigation", "attachment", "empty"].includes(action);
        const downloads = ["attachment", "attribute"].includes(action);
        const timings = [
          row.requestMs,
          row.startMs,
          row.commitMs,
          row.stopMs,
          row.beginMs,
          row.completeMs,
        ];
        const present = [
          navigates,
          navigates,
          action === "navigation",
          navigates,
          downloads,
          downloads,
        ];
        assert.deepEqual(
          timings.map((t) => t !== null),
          present,
        );
        const observations = timings.filter((t) => t !== null);
        assert.deepEqual(
          observations,
          observations.toSorted((a, b) => a - b),
        );
        assert.equal(row.verifiedBytes, downloads ? 129 : null);
        assert.equal(row.getMs !== null, downloads);
        if (downloads) observations.push(row.getMs);
        for (const t of [...observations, row.beaconMs, row.replyMs])
          assert.ok(Number.isInteger(t) && t >= 0);
      }
      assert.equal(median(calls.map((r) => r.replyMs)), expected[index]);
      if (arm === "default" && action === "attachment") {
        assert.equal(median(calls.map((r) => r.completeMs)), 578);
        assert.equal(median(calls.map((r) => r.replyMs - r.completeMs)), 10002);
      }
    }
  }
  const rust = table("navigation", 5);
  assert.deepEqual(
    rust.map((r) => [r.case, r.budgetMs, r.elapsedMs, r.pending]),
    [
      ["none", 10000, 76, "false"],
      ["commit", 10000, 0, "false"],
      ["abort", 450, 452, "false"],
      ["abort", 1250, 1251, "false"],
      ["abort", 10000, 10000, "false"],
    ],
  );
});

test("Same-tab pilot and two independent runs of 59 network trials", () => {
  const routes = table("proxy", 33);
  const rtc = table("stun", 56);
  const alt = table("alt-svc", 32);
  for (const batch of ["pilot", "first", "repeat"]) {
    const pilot = batch === "pilot";
    for (let i = 0; i < (pilot ? 3 : 15); i++) {
      const row = routes.shift();
      const condition = ["normal", "down", 502][i % 3];
      assert.deepEqual(
        [row.batch, row.sequence, row.condition, row.first, row.fresh],
        [batch, i + 1, condition, "A", "A"],
      );
      assert.ok(row.aConnects > 0);
      assert.equal(row.bConnects > 0, condition === "down");
      assert.equal(row.refusals > 0, condition === 502);
      const expect = ["A", "B", "net::ERR_TUNNEL_CONNECTION_FAILED"][i % 3];
      assert.equal(row.affected, expect);
      assert.equal(
        row.later,
        pilot && condition === 502 ? "timeout" : condition === "down" ? "B" : "A",
      );
    }
    if (pilot) continue;
    for (const method of ["udp", "isolated-udp", "rtc-guard", "rtc-pref"]) {
      const policy = method.startsWith("rtc-");
      for (let i = 0; i < (policy ? 8 : 6); i++) {
        const row = rtc.shift();
        const arm = 1 - (i % 2);
        assert.deepEqual(
          [row.batch, row.method, row.sequence, row.https, row.quicOff, row.restricted],
          [batch, method, i + 1, "A", policy ? 1 : arm, policy ? arm : null],
        );
        const limited = method === "rtc-pref" && arm === 1;
        assert.equal(row.packets, method === "udp" || limited ? 0 : 3);
        assert.equal(row.ice, limited ? "complete" : "gathering");
      }
    }
    for (let i = 0; i < 16; i++) {
      const row = alt.shift();
      const proxied = i % 4 >= 2;
      const disabled = i % 2 === 1;
      assert.deepEqual(
        [row.batch, row.sequence, row.proxied, row.quicOff, row.http11Pages],
        [batch, i + 1, Number(proxied), Number(disabled), 3],
      );
      assert.equal(row.packets, proxied || disabled ? 0 : 3);
      if (proxied)
        assert.ok(row.connects >= 3 && row.proxyRequests >= 3 && row.directRequests === 0);
      else assert.ok(row.connects === 0 && row.directRequests >= 3 && row.proxyRequests === 0);
    }
  }
});
