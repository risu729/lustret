import assert from "node:assert/strict";
import { test } from "vitest";
import { fetchManaged, type Request } from "./fetch.ts";
import { build, digest, id, pack, release as releaseOf, version } from "./release.fixture.ts";

const crx = pack(build());
const { pin, checksums, zip } = releaseOf(crx, build({ key: "ordinary" }));
const files: Record<string, string | Buffer> = {
  SHA256SUMS: checksums,
  [`pateat-${version}-chrome.zip`]: zip,
  [`pateat-${version}-managed.crx`]: crx,
};

/** GitHub with one release. It records every request. */
interface Changes {
  release?: object;
  replaced?: Record<string, string | Buffer>;
}

function github({ release = {}, replaced = {} }: Changes = {}) {
  const requests: [url: string, headers: Record<string, string>][] = [];
  const served: typeof files = { ...files, ...replaced };
  const answer = {
    tag_name: `v${version}`,
    immutable: true,
    draft: false,
    prerelease: false,
    assets: Object.keys(served).map((name) => ({ name })),
    ...release,
  };
  const request: Request = async (url, { headers }) => {
    requests.push([url, headers]);
    if (url === `https://api.github.com/repos/risu729/pateat/releases/tags/v${version}`)
      return Response.json(answer);
    const start = `https://github.com/risu729/pateat/releases/download/v${version}/`;
    const body = url.startsWith(start) ? served[url.slice(start.length)] : undefined;
    return new Response(body ?? null, { status: body === undefined ? 404 : 200 });
  };
  return { request, requests };
}

test("the pinned release is fetched and verified", async () => {
  const { request, requests } = github();
  const fetched = await fetchManaged({ pin, token: "synthetic", request });
  assert.deepEqual(fetched.receipt, { version, id, sha256: digest(crx), size: crx.length });
  assert.deepEqual(fetched.crx, crx);
  // Only the API gets the token.
  const authorized = requests.filter(([, headers]) => headers["Authorization"]);
  assert.deepEqual(
    authorized.map(([url]) => new URL(url).host),
    ["api.github.com"],
  );
  assert.equal(requests.length, 4);
});

test("a release that can still change or has other files is refused", async () => {
  const cases: Record<string, Changes> = {
    "not immutable": { release: { immutable: false } },
    "without that property": { release: { immutable: undefined } },
    draft: { release: { draft: true } },
    prerelease: { release: { prerelease: true } },
    "another tag": { release: { tag_name: "v9.9.9" } },
    "an extra file": { replaced: { "extra.txt": "" } },
    "a missing file": { release: { assets: [{ name: "SHA256SUMS" }] } },
  };
  await Promise.all(
    Object.entries(cases).map(async ([name, options]) => {
      const { request, requests } = github(options);
      await assert.rejects(fetchManaged({ pin, request }), /^Error: The pinned release/u, name);
      assert.equal(requests.length, 1, name);
    }),
  );
});

test("other bytes than the pinned ones are refused", async () => {
  const other = pack(build({ description: "other" }));
  const name = `pateat-${version}-managed.crx`;
  const { request } = github({ replaced: { [name]: other } });
  await assert.rejects(fetchManaged({ pin, request }), /Invalid managed Pateat release/u);
});

test("a file that is larger than its kind can be is not read to its end", async () => {
  const sums = { replaced: { SHA256SUMS: Buffer.alloc(1025) } };
  const answer = { release: { body: "a".repeat(2 ** 20) } };
  await Promise.all(
    [sums, answer].map((options) =>
      assert.rejects(fetchManaged({ pin, request: github(options).request }), /Too many bytes/u),
    ),
  );
});

const missing = async () => new Response(null, { status: 404 });
const unused = (): never => assert.fail("requested");
test("a failed answer and a malformed pin are refused", async () => {
  await assert.rejects(fetchManaged({ pin, request: missing }), /GitHub answered 404/u);
  const malformed = ["", pin.trimEnd(), pin + pin, pin.replace("pateat ", "other ")];
  await Promise.all(
    malformed.map((bad) =>
      assert.rejects(fetchManaged({ pin: bad, request: unused }), /must pin one release/u),
    ),
  );
});
