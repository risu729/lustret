// Record the files of Selkies' page after a change of guest/selkies.lock:
// node mcp/pin-desk.mjs SELKIES, with the program from the pinned wheel. It
// needs no display, because nothing connects to it.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

const lock = readFileSync(new URL("../guest/selkies.lock", import.meta.url), "utf8");
const [, version] = lock.split(" ");
const port = 18_082;
const child = spawn(process.argv[2], ["--port", String(port), "--enable-basic-auth=false"], {
  env: { PATH: "/usr/bin:/bin", HOME: "/nonexistent" },
  stdio: ["ignore", "ignore", "ignore"],
});
const load = async (path) => {
  const answer = await fetch(`http://127.0.0.1:${port}${path}`);
  assert.equal(answer.status, 200, path);
  return [answer.headers.get("content-type"), Buffer.from(await answer.arrayBuffer())];
};
async function ready(tries) {
  try {
    return await load("/");
  } catch (error) {
    if (tries === 0 || child.exitCode !== null) throw error;
    await sleep(200);
    return ready(tries - 1);
  }
}

try {
  const [, page] = await ready(50);
  const named = [...page.toString().matchAll(/(?:src|href)="(?:\.\/)?([\w./-]+)"/gu)];
  const paths = ["/", ...new Set(named.map(([, name]) => `/${name}`))].toSorted();
  // The policy names the scripts within the page.
  const inline = page
    .toString()
    .split("<script>")
    .slice(1)
    .map((rest) => rest.slice(0, rest.indexOf("</script>")))
    .map((script) => `sha256-${createHash("sha256").update(script).digest("base64")}`);
  const files = {};
  const found = await Promise.all(paths.map(load));
  for (const [index, [type, body]] of found.entries())
    files[paths[index]] = [type, createHash("sha256").update(body).digest("hex")];
  writeFileSync(
    new URL("desk.json", import.meta.url),
    `${JSON.stringify({ version, inline, files }, null, 2)}\n`,
  );
} finally {
  child.kill();
}
