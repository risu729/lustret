import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { limit } from "./receipt.ts";
import { verifyManaged } from "./verify.ts";

const lock = new URL("./pateat.lock", import.meta.url);
const repository = "risu729/pateat";
const MiB = 1024 * 1024;
// The ordinary ZIP is about 5 MB. Nothing in a release should come near its limit.
const largest = { release: MiB, checksums: 1024, zip: 64 * MiB, crx: limit };

function requireValid(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

/** Anything that answers as `fetch` does. */
export type Request = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal },
) => Promise<Response>;

async function download(
  request: Request,
  url: string,
  most: number,
  headers: Record<string, string> = {},
) {
  const response = await request(url, { headers, signal: AbortSignal.timeout(60_000) });
  requireValid(response.status === 200, `GitHub answered ${response.status} for ${url}`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    requireValid(size <= most, `Too many bytes from ${url}`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

interface GitHubRelease {
  tag_name?: unknown;
  immutable?: unknown;
  draft?: unknown;
  prerelease?: unknown;
  assets: { name: string }[];
}

/**
 * Download the pinned release and verify its files. GitHub must report it as published and
 * immutable, with exactly the three files of the release contract.
 */
export async function fetchManaged({
  pin,
  token,
  request = fetch,
}: {
  pin: string;
  token?: string | undefined;
  request?: Request;
}) {
  const [, version] = /^risu729\/pateat v(\d+\.\d+\.\d+) [a-f0-9]{64}\n$/u.exec(pin) ?? [];
  requireValid(version, "managed/pateat.lock must pin one release");
  // A release without these fields is refused or stops the build.
  const release: GitHubRelease = JSON.parse(
    String(
      await download(
        request,
        `https://api.github.com/repos/${repository}/releases/tags/v${version}`,
        largest.release,
        {
          Accept: "application/vnd.github+json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
      ),
    ),
  );
  const names = [
    "SHA256SUMS",
    `pateat-${version}-chrome.zip`,
    `pateat-${version}-managed.crx`,
  ] as const;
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
  const file = (name: string, most: number) =>
    download(
      request,
      `https://github.com/${repository}/releases/download/v${version}/${name}`,
      most,
    );
  const [checksums, zip, crx] = await Promise.all([
    file(names[0], largest.checksums),
    file(names[1], largest.zip),
    file(names[2], largest.crx),
  ]);
  return { crx, receipt: verifyManaged({ pin, checksums: checksums.toString(), zip, crx }) };
}

if (import.meta.main) {
  const [directory, ...rest] = process.argv.slice(2);
  requireValid(directory && rest.length === 0, "Usage: fetch.ts <new directory>");
  const pin = await readFile(lock, "utf8");
  const { crx, receipt } = await fetchManaged({ pin, token: process.env["GITHUB_TOKEN"] });
  await mkdir(directory);
  // Vite uploads what is in assets/. The receipt goes into the configuration.
  await mkdir(join(directory, "assets"));
  await writeFile(join(directory, "assets", "pateat-managed.crx"), crx);
  await writeFile(join(directory, "receipt.json"), `${JSON.stringify(receipt)}\n`);
  console.log(`Verified managed Pateat ${receipt.version} (${receipt.id})`);
}
