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
import { createInterface } from "node:readline";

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
  const inline = [...page.matchAll(/<script>(.*?)<\/script>/gisu)].map(
    ([, script]) => `sha256-${createHash("sha256").update(script).digest("base64")}`,
  );
  return { files, desk: { version, inline } };
}

async function download(pin, program) {
  const [, version, digest] =
    /^selkies-project\/selkies (\d+\.\d+\.\d+) ([a-f0-9]{64})\n$/u.exec(pin) ?? [];
  requireValid(version, "guest/selkies.lock must pin one release");
  const wheel = `selkies-${version}-py3-none-manylinux_2_17_x86_64.whl`;
  const file = `${program}.whl`;
  const source = `https://github.com/selkies-project/selkies/releases/download/${version}/${wheel}`;
  const limits = ["--proto", "=https", "--retry", "3", "--max-time", "90"];
  const got = spawnSync("curl", ["-fsSL", ...limits, "-o", file, source], { stdio: "inherit" });
  requireValid(got.status === 0, `${wheel} did not come`);
  const found = createHash("sha256")
    .update(await readFile(file))
    .digest("hex");
  requireValid(found === digest, `${wheel} has another SHA-256`);
  const { status, stdout } = spawnSync(
    "unzip",
    ["-p", file, `selkies-${version}.data/scripts/selkies`],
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

// Until this program has the port, another one could answer there.
async function listening(child, port) {
  const { promise, resolve, reject } = Promise.withResolvers();
  const lines = createInterface({ input: child.stderr });
  lines.on("line", (line) => {
    if (line.endsWith(` running on http://127.0.0.1:${port}`)) resolve();
  });
  lines.on("close", () => reject(new Error("Selkies did not start")));
  await promise;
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
      stdio: ["ignore", "ignore", "pipe"],
      timeout: 60_000,
    });
    const ended = once(child, "exit");
    try {
      await listening(child, port);
      const { files, desk } = await collect(version, (path) => read(port, path));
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
