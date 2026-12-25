// Get the files of Selkies' page from the release that guest/selkies.lock pins:
// node desk-files.mjs <new directory>. The program has them inside and gives them
// out over HTTP. It runs here without a display, a credential or a site, unlike the
// one in the guest.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

function requireValid(condition, message) {
  if (!condition) throw new Error(message);
}

// The files beside the page that a text names.
const named = (text, pattern) =>
  [...new Set([...text.matchAll(pattern)].map(([, name]) => name))].filter(
    (name) => !/^(?:[a-z]+:|\/|#)/u.test(name),
  );

// Everything that the page names, below one path with the version. Browsers can then
// keep the files, although the page itself has another address for every task.
export async function collect(version, load) {
  const base = `/desk/${version}/`;
  const files = new Map();
  const html = (await load("/")).toString();
  const links = named(html, /(?:src|href)="([^"]+)"/gu);
  await Promise.all(
    links.map(async (link) => files.set(posix.normalize(link), await load(posix.join("/", link)))),
  );
  requireValid(files.size > 1, "Selkies' page names no files");
  const styles = [...files].filter(([name]) => name.endsWith(".css"));
  const fonts = styles.flatMap(([name, text]) =>
    named(text.toString(), /url\(["']?([^"')]+)["']?\)/gu).map((link) =>
      posix.join(posix.dirname(name), link),
    ),
  );
  await Promise.all(fonts.map(async (name) => files.set(name, await load(`/${name}`))));
  const page = html.replaceAll(/(src|href)="([^"]+)"/gu, (all, attribute, link) =>
    links.includes(link) ? `${attribute}="${base}${posix.normalize(link)}"` : all,
  );
  files.set("index.html", Buffer.from(page));
  for (const name of files.keys())
    requireValid(/^[\w-]+(?:[./][\w-]+)+$/u.test(name), `Unexpected file ${name}`);
  // The policy of the page names the scripts within it.
  const inline = [...page.matchAll(/<script>(.*?)<\/script>/gsu)].map(
    ([, script]) => `sha256-${createHash("sha256").update(script).digest("base64")}`,
  );
  return { files, desk: { version, inline } };
}

async function download(pin, program) {
  const [, version, digest] =
    /^selkies-project\/selkies (\d+\.\d+\.\d+) ([a-f0-9]{64})\n$/u.exec(pin) ?? [];
  requireValid(version, "guest/selkies.lock must pin one release");
  const wheel = `selkies-${version}-py3-none-manylinux_2_17_x86_64.whl`;
  const response = await fetch(
    `https://github.com/selkies-project/selkies/releases/download/${version}/${wheel}`,
    { signal: AbortSignal.timeout(90_000) },
  );
  requireValid(response.status === 200, `GitHub answered ${response.status} for ${wheel}`);
  const body = Buffer.from(await response.arrayBuffer());
  const found = createHash("sha256").update(body).digest("hex");
  requireValid(found === digest, `${wheel} has another SHA-256`);
  await writeFile(`${program}.whl`, body);
  const { status, stdout } = spawnSync(
    "unzip",
    ["-p", `${program}.whl`, `selkies-${version}.data/scripts/selkies`],
    { maxBuffer: 2 ** 28 },
  );
  requireValid(status === 0, `${wheel} does not open`);
  await writeFile(program, stdout, { mode: 0o700 });
  return version;
}

async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  server.close();
  await once(server, "close");
  return port;
}

async function read(port, path) {
  const answer = await fetch(`http://127.0.0.1:${port}${path}`);
  requireValid(answer.status === 200, `Selkies answered ${answer.status} for ${path}`);
  return Buffer.from(await answer.arrayBuffer());
}

async function ready(ask, tries = 50) {
  try {
    await ask("/");
  } catch (error) {
    if (tries === 0) throw error;
    await sleep(200);
    await ready(ask, tries - 1);
  }
}

async function main(directory) {
  const pin = await readFile(new URL("../guest/selkies.lock", import.meta.url), "utf8");
  await mkdir(directory);
  const temporary = await mkdtemp(join(tmpdir(), "lustret-desk-"));
  try {
    const program = join(temporary, "selkies");
    const version = await download(pin, program);
    const port = await freePort();
    const child = spawn(program, ["--port", String(port), "--enable-basic-auth=false"], {
      env: { PATH: "/usr/bin:/bin", HOME: temporary },
      stdio: "ignore",
    });
    const ended = once(child, "exit");
    try {
      // Whatever else might listen there is not Selkies.
      const ask = async (path) => {
        const body = await read(port, path);
        requireValid(child.exitCode === null && child.signalCode === null, "Selkies has ended");
        return body;
      };
      await ready(ask);
      const { files, desk } = await collect(version, ask);
      // Vite uploads what is in assets/. The rest goes into the configuration.
      const assets = join(directory, "assets", "desk", version);
      await Promise.all(
        [...files].map(async ([name, body]) => {
          await mkdir(dirname(join(assets, name)), { recursive: true });
          await writeFile(join(assets, name), body);
        }),
      );
      await writeFile(join(directory, "desk.json"), `${JSON.stringify(desk)}\n`);
      console.log(`Took ${files.size} files out of Selkies ${version}`);
    } finally {
      child.kill();
      await ended;
    }
  } finally {
    await rm(temporary, { recursive: true });
  }
}

if (import.meta.main) {
  const [directory, ...rest] = process.argv.slice(2);
  requireValid(directory && rest.length === 0, "Usage: desk-files.mjs <new directory>");
  await main(directory);
}
