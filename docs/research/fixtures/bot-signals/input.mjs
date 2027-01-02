// Compare the input that a page receives from browse with and without its pacing.
// Usage: input.mjs CHROME EXTENSION_DIR BROWSE [ROUNDS]. Needs DISPLAY.
/* oxlint-disable no-await-in-loop -- One browser and one step at a time. */
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { start } from "./chrome.mjs";

const run = promisify(execFile);
const [chrome, directory, browse, rounds = "8"] = process.argv.slice(2);
// Chrome derives the ID of the extension from the real path.
const extension = await realpath(directory);

// The page logs what arrives and counts the clicks that reach the button.
const html = `<!doctype html><title>Input</title>
<button id="go" style="position:absolute;left:600px;top:300px;width:200px;height:60px">Go</button>
<input id="text" style="position:absolute;left:300px;top:600px;width:300px;height:30px">
<script>
globalThis.events = [];
for (const type of ["pointermove", "pointerdown", "pointerup", "keydown", "keyup"])
  addEventListener(type, (e) => events.push([type, e.timeStamp, e.clientX, e.clientY]), true);
globalThis.clicks = 0;
document.getElementById("go").onclick = () => (clicks += 1);
</script>`;

const script = `await page.goto("ORIGIN");
await page.click("#go");
await page.fill("#text", "hello");
await page.locator("#text").pressSequentially(" again");
return await page.evaluate(() => {
  const s = document.createElement("script");
  s.textContent = "document.title = JSON.stringify({ clicks, value: document.getElementById('text').value, events })";
  document.body.append(s);
  return document.title;
});`;

const median = (values) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];

function summary({ events }) {
  const of = (type) => events.filter(([name]) => name === type);
  const [down] = of("pointerdown");
  const [up] = of("pointerup");
  const keys = of("keydown");
  const ups = of("keyup");
  return {
    moves: events.filter(([name, time]) => name === "pointermove" && time <= down[1]).length,
    offCenter: Math.hypot(down[2] - 700, down[3] - 330),
    hold: up[1] - down[1],
    keys: keys.length,
    keyHold: median(keys.map(([, time], at) => ups[at][1] - time)),
    keyGap: median(keys.slice(1).map(([, time], at) => time - keys[at][1])),
  };
}

const site = createServer((_, response) => {
  response.setHeader("content-type", "text/html");
  response.end(html);
});
await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${site.address().port}/`;

for (const pacing of ["off", "on"]) {
  const home = await mkdtemp(path.join(tmpdir(), "input-"));
  const environment = {
    HOME: home,
    PATH: "/usr/bin:/bin",
    OPENCODE_BROWSER_HOME: home,
    OPENCODE_BROWSER_AUTO_UPDATE: "off",
    OPENCODE_BROWSER_AUTOSTART: "0",
    OPENCODE_BROWSER_HUMAN_INPUT: pacing,
  };
  const browser = start(
    chrome,
    [`--load-extension=${extension}`, "--silent-debugger-extension-api"],
    path.join(home, "profile"),
  );
  const id = await browser.extension(extension);
  environment.OPENCODE_BROWSER_STORE_ID = id;
  const relay = spawn(browse, ["serve"], { env: environment, stdio: "ignore" });
  await sleep(1000);
  const pair = spawn(browse, ["pair", "--wait-seconds", "15"], { env: environment });
  const line = await new Promise((resolve, reject) => {
    pair.stdout.once("data", (data) => resolve(String(data)));
    pair.once("exit", () => reject(new Error("No pairing code")));
  });
  const code = /^Pairing code: ([\w-]+)/u.exec(line)[1].replaceAll("-", "");
  await browser.open(`chrome-extension://${id}/welcome.html#code=${code}`);
  const status = await new Promise((resolve) => pair.once("exit", resolve));
  assert.equal(status, 0);
  const results = [];
  let failed = 0;
  for (let round = 0; round < Number(rounds); round += 1) {
    const begun = performance.now();
    try {
      const { stdout } = await run(
        browse,
        ["execute", script.replace("ORIGIN", origin), "--timeoutMs", "20000"],
        {
          env: environment,
        },
      );
      const report = JSON.parse(/^\{.*\}$/mu.exec(stdout)[0]);
      assert.deepEqual([report.clicks, report.value], [1, "hello again"]);
      results.push({ ...summary(report), total: performance.now() - begun });
    } catch (error) {
      failed += 1;
      console.error(error.message.slice(0, 500));
    }
  }
  const medians = Object.fromEntries(
    Object.keys(results[0] ?? {}).map((key) => [
      key,
      Math.round(median(results.map((one) => one[key])) * 10) / 10,
    ]),
  );
  console.log(JSON.stringify({ pacing, completed: results.length, failed, medians }));
  await browser.stop();
  const ended = new Promise((resolve) => relay.once("exit", resolve));
  relay.kill();
  await ended;
  await rm(home, { recursive: true, force: true });
}
site.closeAllConnections();
site.close();
