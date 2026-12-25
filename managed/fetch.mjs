import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { verifyManaged } from "./verify.mjs";

const lock = new URL("./pateat.lock", import.meta.url);
const repository = "risu729/pateat";
// The ordinary ZIP is about 5 MB. Nothing in a release should come near this.
const largest = 64 * 1024 * 1024;

function requireValid(condition, message) {
  if (!condition) throw new Error(message);
}

async function download(request, url, headers = {}) {
  const response = await request(url, { headers, signal: AbortSignal.timeout(60_000) });
  requireValid(response.status === 200, `GitHub answered ${response.status} for ${url}`);
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    requireValid(size <= largest, `Too many bytes from ${url}`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * Download the pinned release and verify its files. GitHub must report it as published and
 * immutable, with exactly the three files of the release contract.
 */
export async function fetchManaged({ pin, token, request = fetch }) {
  const [, version] = /^risu729\/pateat v(\d+\.\d+\.\d+) [a-f0-9]{64}\n$/u.exec(pin) ?? [];
  requireValid(version, "managed/pateat.lock must pin one release");
  const release = JSON.parse(
    await download(
      request,
      `https://api.github.com/repos/${repository}/releases/tags/v${version}`,
      {
        Accept: "application/vnd.github+json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    ),
  );
  const names = ["SHA256SUMS", `pateat-${version}-chrome.zip`, `pateat-${version}-managed.crx`];
  requireValid(
    release.tag_name === `v${version}` &&
      release.immutable === true &&
      release.draft === false &&
      release.prerelease === false,
    "The pinned release is not published and immutable",
  );
  requireValid(
    JSON.stringify(release.assets.map(({ name }) => name).toSorted()) === JSON.stringify(names),
    "The pinned release has other files",
  );
  // Public files, so no credential goes to the storage that GitHub redirects to.
  const [checksums, zip, crx] = await Promise.all(
    names.map((name) =>
      download(request, `https://github.com/${repository}/releases/download/v${version}/${name}`),
    ),
  );
  return { crx, receipt: verifyManaged({ pin, checksums: checksums.toString(), zip, crx }) };
}

if (import.meta.main) {
  const [directory, ...rest] = process.argv.slice(2);
  requireValid(directory && rest.length === 0, "Usage: fetch.mjs <new directory>");
  const pin = await readFile(lock, "utf8");
  const { crx, receipt } = await fetchManaged({ pin, token: process.env.GITHUB_TOKEN });
  await mkdir(directory);
  // Vite uploads what is in assets/. The receipt goes into the configuration.
  await mkdir(join(directory, "assets"));
  await writeFile(join(directory, "assets", "pateat-managed.crx"), crx);
  await writeFile(join(directory, "receipt.json"), `${JSON.stringify(receipt)}\n`);
  console.log(`Verified managed Pateat ${receipt.version} (${receipt.id})`);
}
