import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";

const [packages, executable] = process.argv.slice(2);
assert(packages && executable, "Usage: probe.mjs NODE_MODULES CHROME");
const { chromium } = createRequire(join(packages, "probe.cjs"))("playwright");

// Every host is synthetic and resolves to loopback.
const site = "example.test";
const hosts = [site, `app.${site}`, `www.${site}`, "other.test"];
const server = createServer((request, response) => {
  const url = new URL(request.url, `http://${request.headers.host}`);
  if (url.pathname === "/worker.js") {
    response.setHeader("content-type", "text/javascript");
    response.end("self.addEventListener('fetch', () => {});");
    return;
  }
  if (url.pathname === "/seed") {
    const domain = url.hostname.split(".").slice(-2).join(".");
    response.setHeader("set-cookie", [
      "host=1; Max-Age=9000; Path=/",
      `domain=1; Max-Age=9000; Path=/; Domain=${domain}`,
    ]);
  }
  const embed = hosts.find((host) => host === url.searchParams.get("embed"));
  response.setHeader("content-type", "text/html");
  response.end(embed ? `<iframe src="http://${embed}:${url.port}/"></iframe>` : "<p>Synthetic</p>");
});
await new Promise((resolve) => {
  server.listen(0, "127.0.0.1", resolve);
});
const { port } = server.address();
const origins = hosts.map((host) => `http://${host}:${port}`);

async function seed() {
  localStorage.setItem("marker", "1");
  sessionStorage.setItem("marker", "1");
  await new Promise((resolve, reject) => {
    const opening = indexedDB.open("marker", 1);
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
  const [databases, cacheNames, registrations] = await Promise.all([
    indexedDB.databases(),
    caches.keys(),
    navigator.serviceWorker.getRegistrations(),
  ]);
  return {
    cookies: document.cookie.split("; ").filter(Boolean).length,
    local: localStorage.length,
    session: sessionStorage.length,
    databases: databases.length,
    caches: cacheNames.length,
    workers: registrations.length,
  };
}

const profile = mkdtempSync(join(tmpdir(), "site-reset-"));
// Start Chrome directly. Playwright's own flags turn storage partitioning off.
const chrome = spawn(
  executable,
  [
    "--headless",
    "--no-first-run",
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    "--host-resolver-rules=MAP *.test 127.0.0.1",
    `--unsafely-treat-insecure-origin-as-secure=${origins.join(",")}`,
    ...(process.getuid() === 0 ? ["--no-sandbox"] : []),
    "about:blank",
  ],
  { stdio: ["ignore", "ignore", "pipe"] },
);
const exited = once(chrome, "exit");
try {
  let endpoint;
  for await (const line of createInterface({ input: chrome.stderr })) {
    endpoint = /^DevTools listening on (ws:.+)$/u.exec(line)?.[1];
    if (endpoint) break;
  }
  chrome.stderr.resume();
  const browser = await chromium.connectOverCDP(endpoint);
  const [context] = browser.contexts();
  const open = async (url) => {
    const page = await context.newPage();
    await page.goto(url);
    return page;
  };

  const documents = await Promise.all(
    origins.map(async (origin, index) => {
      const page = await open(`${origin}/seed`);
      await page.evaluate(seed);
      return { name: hosts[index], page, frame: () => page.mainFrame() };
    }),
  );
  // A frame of one site inside a page of the other has partitioned storage.
  const app = hosts[1];
  const other = hosts[3];
  for (const [top, inner] of [
    [other, app],
    [app, other],
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- Both pages write to one shared profile.
    const page = await open(`http://${top}:${port}/?embed=${inner}`);
    const frame = () => page.frames()[1];
    // oxlint-disable-next-line no-await-in-loop -- Finish one partition before opening the next.
    await frame().evaluate(seed);
    documents.push({ name: `${inner} in ${top}`, page, frame });
  }
  const survey = async (stage) => {
    const rows = await Promise.all(
      documents.map(async ({ name, frame }) => [name, await frame().evaluate(read)]),
    );
    console.log(stage);
    console.table(Object.fromEntries(rows));
    return Object.fromEntries(rows);
  };

  const settings = await open("chrome://settings/content/all");
  await settings.evaluate((list) => {
    for (const origin of list) chrome.send("setOriginPermissions", [origin, "location", "allow"]);
  }, origins);
  await settings.reload();
  const permissions = () =>
    settings.evaluate(async (list) => {
      const { sendWithPromise } = await import("chrome://resources/js/cr.js");
      const rows = await Promise.all(
        list.map((origin) => sendWithPromise("getOriginPermissions", origin, ["location"])),
      );
      return rows.map(([{ setting }]) => setting);
    }, origins);

  const before = await survey("Before");
  // Frames have no cookies here, because partitioned ones need HTTPS.
  const seeded = { cookies: 2, local: 1, session: 1, databases: 1, caches: 1, workers: 1 };
  for (const host of hosts) assert.deepEqual(before[host], seeded);
  for (const frame of [`${other} in ${app}`, `${app} in ${other}`])
    assert.deepEqual(before[frame], { ...seeded, cookies: 0 });
  assert.deepEqual(await permissions(), ["allow", "allow", "allow", "allow"]);
  const entry = settings.locator("site-entry").filter({ hasText: site }).first();
  await entry.locator("#removeSiteButton").click();
  const dialog = settings.locator("cr-dialog[open]");
  console.log("Dialog", (await dialog.innerText()).replaceAll(/\s+/gu, " "));
  await dialog.locator(".action-button").click();
  // Deletion reports no completion to the page.
  await sleep(2000);
  await survey("After, in open documents");
  // The other site was listed too, because of its embedded frame.
  assert.deepEqual(await permissions(), ["ask", "ask", "ask", "ask"]);
  await Promise.all(
    documents.map(async ({ page }) => {
      const url = new URL(page.url());
      if (url.pathname === "/seed") url.pathname = "/";
      await page.goto(url.href);
    }),
  );
  const after = await survey("After, in reloaded documents");

  const gone = { cookies: 0, local: 0, session: 1, databases: 0, caches: 0, workers: 0 };
  for (const name of [...hosts.slice(0, 3), `${other} in ${app}`])
    assert.deepEqual(after[name], gone);
  for (const name of [other, `${app} in ${other}`]) assert.deepEqual(after[name], before[name]);
  console.log(browser.version());
  await browser.close();
} finally {
  chrome.kill();
  await exited;
  server.closeAllConnections();
  server.close();
  rmSync(profile, { recursive: true, force: true });
}
