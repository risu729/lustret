// Which of the guest's Chrome flags can a page notice? Each setup changes one
// flag, and the page itself reports what it sees, without a debugging client.
// Usage: flags.mjs CHROME. Needs DISPLAY.
/* oxlint-disable no-await-in-loop -- One browser and one step at a time. */
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { start } from "./chrome.mjs";

const [chrome] = process.argv.slice(2);
const probe = await readFile(new URL("probe.js", import.meta.url), "utf8");

// The flags of guest/supervisor/src/main.rs that could reach a page.
const flags = [
  "--accept-lang=en-US,en,ja",
  "--use-fake-device-for-media-stream",
  "--deny-permission-prompts",
  "--silent-debugger-extension-api",
  "--disable-optimization-guide-model-downloads-for-benchmarking",
  "--disable-back-forward-cache",
  "--disable-blink-features=AutomationControlled",
  "--remote-debugging-pipe",
];
const setups = {
  none: [],
  ...Object.fromEntries(flags.map((flag) => [flag, [flag]])),
  all: flags,
  "all, LANG=en_US.UTF-8": flags,
};

// Reads the signals, leaves, comes back and asks for a permission.
const page = `<!doctype html><title>Flags</title><script>${probe}</script><script>
const ask = async () => {
  const waiting = new Promise((resolve) => setTimeout(resolve, 1500, "waits"));
  return Promise.race([Notification.requestPermission(), waiting]);
};
addEventListener("pageshow", async ({ persisted }) => {
  if (!sessionStorage.report) {
    sessionStorage.report = JSON.stringify(await probe());
    location.href = "/away";
    return;
  }
  // An open prompt would keep the page out of the back/forward cache.
  const report = { ...JSON.parse(sessionStorage.report), keptOnLeaving: persisted, asked: await ask() };
  await fetch("/report", { method: "POST", body: JSON.stringify(report) });
});
</script>`;
const away = `<!doctype html><script>onload = () => setTimeout(() => history.back(), 300)</script>`;

async function observe(name, args) {
  const reported = Promise.withResolvers();
  let acceptLanguage;
  const site = createServer(async (request, response) => {
    if (request.method === "POST") {
      const body = (await request.toArray()).join("");
      response.end();
      reported.resolve({ acceptLanguage, ...JSON.parse(body) });
      return;
    }
    if (request.url === "/") acceptLanguage = request.headers["accept-language"];
    response.setHeader("content-type", "text/html");
    response.end(request.url === "/away" ? away : page);
  }).listen(0, "127.0.0.1");
  await once(site, "listening");
  const profile = await mkdtemp(path.join(tmpdir(), "flags-"));
  const env = name.includes("LANG=") ? { LANG: "en_US.UTF-8" } : {};
  const url = `http://127.0.0.1:${site.address().port}/`;
  const browser = start(chrome, args, profile, { pipe: false, env, url });
  const limit = setTimeout(() => reported.reject(new Error(`No report: ${name}`)), 20_000);
  try {
    return await reported.promise;
  } finally {
    clearTimeout(limit);
    await browser.stop();
    site.closeAllConnections();
    site.close();
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

const leaves = (value, key = "") =>
  value !== null && typeof value === "object"
    ? Object.entries(value).flatMap(([name, part]) => leaves(part, key ? `${key}.${name}` : name))
    : [[key, value]];

const seen = {};
for (const [name, args] of Object.entries(setups))
  seen[name] = Object.fromEntries(leaves(await observe(name, args)));
const plain = seen.none;
const changes = Object.fromEntries(
  Object.entries(seen).map(([name, report]) => [
    name,
    Object.fromEntries(
      [...new Set([...Object.keys(plain), ...Object.keys(report)])]
        .filter((key) => plain[key] !== report[key])
        .map((key) => [key, [plain[key] ?? null, report[key] ?? null]]),
    ),
  ]),
);
console.log(JSON.stringify(changes, null, 1));
// Only the pipe makes Chrome call itself automated, and not beside the flag that
// switches that off.
for (const name of Object.keys(setups))
  assert.equal(seen[name]["automation.webdriver"], name.includes("pipe"), name);
console.log("PASS");
