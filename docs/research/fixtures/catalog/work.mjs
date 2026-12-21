import { compare } from "./tests/setup.mjs";
import { repeatCipher } from "./tests/fixtures.mjs";
import { setupSnapshot } from "./tests/managed.mjs";
import { openVerified } from "./workers/vault/operations.mjs";
import { openSnapshot } from "./.build/bw_client.js";
import { cipherFieldEvidence } from "pateat/apps/extension/src/connections/field-evidence";
import { strict as assert } from "node:assert";
const n = 1024;
const order = Number(process.argv[2]) % 2;
const r = { n, order };
await compare("uri-totp", async ({ prepared, enrollment }) => {
  const src = repeatCipher(prepared, n);
  const mock = await setupSnapshot(src, enrollment);
  assert.equal(await mock.stage(), true);
  const baseline = JSON.stringify((await mock.client.catalog()).items);
  r.metaBytes = Buffer.byteLength(baseline);
  async function measure(step) {
    const t = performance.now();
    let processed = 0,
      opens = 0;
    const parts = [];
    for (let offset = 0; offset < n; offset += step) {
      const selection = step === n ? undefined : { op: "catalog", offset };
      // oxlint-disable-next-line no-await-in-loop -- Measure one page at a time and close its provider before opening the next.
      const { provider, data } = await openVerified(
        openSnapshot,
        mock.record,
        mock.ciphertext,
        selection,
      );
      try {
        opens++;
        for (const [ix, item] of provider.items.entries()) {
          const cipher = data.ciphers[offset + ix];
          assert.equal(cipher.id.toLowerCase(), item.id);
          // oxlint-disable-next-line no-await-in-loop -- Keep per-item processing serial for the comparison with the baseline.
          const metadata = { ...item, ...(await cipherFieldEvidence(cipher)) };
          parts.push(JSON.stringify(metadata));
          processed++;
        }
      } finally {
        provider.close();
      }
    }
    const actual = "[" + parts.join(",") + "]";
    const ms = Math.round(performance.now() - t);
    assert.ok(actual === baseline);
    assert.equal(processed, n);
    r[step === n ? "whole" : "paged"] = { ms, opens, processed };
  }
  const [first, second] = order ? [64, n] : [n, 64];
  await measure(first);
  await measure(second);
  r.metadataMatches = true;
  console.log(JSON.stringify(r));
});
