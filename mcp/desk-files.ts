// Get the files of Selkies' page from the release that guest/selkies.lock pins:
// node desk-files.ts <directory>. The program has them inside and gives them
// out over HTTP. It runs here without a display, a credential or a site, unlike the
// one in the guest.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { fileURLToPath, URL } from "node:url";

function requireValid(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

// The files beside the page that a text names.
const named = (text: string, pattern: RegExp) =>
  [...new Set([...text.matchAll(pattern)].map(([, name = ""]) => name))].filter(
    (name) => !/^(?:[a-z]+:|\/|#)/u.test(name),
  );

// Everything that the page names, below one path with the version. Browsers can then
// keep the files, although the page itself has another address for every task.
export async function collect(version: string, load: (path: string) => Promise<Buffer>) {
  const base = `/desk/${version}/`;
  const files = new Map<string, Buffer>();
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
    ([, script = ""]) => `sha256-${createHash("sha256").update(script).digest("base64")}`,
  );
  return { files, desk: { version, inline } };
}

// The same script puts the program into the image. It checks the digest.
async function unpack(directory: string) {
  const guest = new URL("../guest/", import.meta.url);
  await copyFile(new URL("selkies.lock", guest), join(directory, "selkies.lock"));
  const script = fileURLToPath(new URL("selkies.sh", guest));
  const { status } = spawnSync("bash", [script], { cwd: directory, stdio: "inherit" });
  requireValid(status === 0, "The program of guest/selkies.lock did not come");
  await chmod(join(directory, "selkies"), 0o700);
  return (await readFile(join(directory, "version"), "utf8")).trim();
}

const host = "127.0.0.1";
async function freePort() {
  const server = createServer().listen(0, host);
  await once(server, "listening");
  const address = server.address();
  requireValid(address !== null && typeof address === "object", "No free port");
  server.close();
  await once(server, "close");
  return address.port;
}

async function read(port: number, path: string) {
  const answer = await fetch(`http://${host}:${port}${path}`);
  requireValid(answer.status === 200, `Selkies answered ${answer.status} for ${path}`);
  return Buffer.from(await answer.arrayBuffer());
}

// Until this program has the port, another one could answer there. Its log names
// every address that it listens on.
async function listening(child: { stderr: Readable }, port: number) {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const lines = createInterface({ input: child.stderr });
  lines.on("line", (line) => {
    if (line.endsWith(` running on http://${host}:${port}`)) resolve();
  });
  lines.on("close", () => reject(new Error("Selkies did not start")));
  await promise;
}

async function main(directory: string) {
  await mkdir(directory, { recursive: true });
  const temporary = await mkdtemp(join(tmpdir(), "lustret-desk-"));
  try {
    const version = await unpack(temporary);
    const port = await freePort();
    const child = spawn(
      join(temporary, "selkies"),
      ["--addr", host, "--port", String(port), "--enable-basic-auth=false"],
      {
        env: { PATH: "/usr/bin:/bin", HOME: temporary },
        stdio: ["ignore", "ignore", "pipe"],
        timeout: 60_000,
      },
    );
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
  requireValid(directory && rest.length === 0, "Usage: desk-files.ts <directory>");
  await main(directory);
}
