// Run both built Workers and the built image together, with the names, exports
// and bindings of their deployment configurations. The build and the upload's
// dry run do not compare those with the code.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { Miniflare } from "miniflare";
import { digest, id, pack } from "../managed/crx.fixture.mjs";
import { docker, engine } from "./engine.mjs";

const settings = {
  MCP_HOST: "mcp.example.test",
  ACCESS_ISSUER: "https://owner-test.cloudflareaccess.com",
  ACCESS_AUDIENCE: "test-app",
  OWNER_SUBJECT: "test-user",
  FILES_HOST: "files.example.test",
  BLOCKED_HOSTS: "own.example.com",
};

async function built(directory, handler = assert.fail) {
  const output = new URL(`../${directory}/.cloudflare/output/v1/workers/default/`, import.meta.url);
  const [config, contents] = await Promise.all([
    readFile(new URL("worker.config.json", output), "utf8").then(JSON.parse),
    readFile(new URL("bundle/index.js", output), "utf8"),
  ]);
  assert.equal(config.workersDev, false);
  assert.equal(config.previewUrls, false);
  assert.equal(config.triggers, undefined);
  assert.equal(config.domains, undefined);
  const local = {
    secret: (name) => ({ type: "text", value: settings[name] }),
    "vpc-network": (_, { networkId }) => ({ type: "worker", worker: networkId }),
  };
  const env = Object.entries(config.env ?? {}).map(([name, binding]) => [
    name,
    local[binding.type]?.(name, binding) ?? binding,
  ]);
  return {
    config: {
      ...config,
      env: Object.fromEntries(env),
      manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents } } },
    },
    dev: { outboundService: { type: "fetcher", handler } },
  };
}

// Stands for the account's virtual network.
const network = {
  config: {
    name: "cf1:network",
    compatibilityDate: "2026-12-17",
    manifest: {
      mainModule: "index.js",
      modules: {
        "index.js": {
          type: "esm",
          contents: await readFile(new URL("sites.fixture.mjs", import.meta.url), "utf8"),
        },
      },
    },
  },
};

// A small extension in place of managed Pateat. It asks for the vault as Pateat
// does and shows nothing.
function release() {
  const manifest = {
    manifest_version: 3,
    name: "Synthetic Pateat",
    version: "0.1.0",
    host_permissions: ["http://*/*"],
    background: { service_worker: "background.js" },
    web_accessible_resources: [{ resources: ["frame.html"], matches: ["http://*/*"] }],
  };
  const background = `const ask = async (body) => {
  const reply = await fetch("http://pateat.invalid/vault", {
    method: "POST", body: JSON.stringify(body), credentials: "omit", redirect: "error",
  });
  return reply.json();
};
ask({ op: "session" }).then((account) => ask({ op: "scan", previous: null, account }));`;
  const zip = execFileSync(
    "/usr/bin/python3",
    [
      "-IBSc",
      `import io, json, sys, zipfile
out = io.BytesIO()
with zipfile.ZipFile(out, "w") as archive:
    for name, text in json.load(sys.stdin).items():
        archive.writestr(name, text)
sys.stdout.buffer.write(out.getvalue())`,
    ],
    {
      input: JSON.stringify({
        "manifest.json": JSON.stringify(manifest),
        "background.js": background,
        "frame.html": "synthetic",
      }),
    },
  );
  const crx = pack(zip);
  const receipt = { version: manifest.version, id, sha256: digest(crx), size: crx.length };
  return { crx, receipt };
}

async function managed(runtime) {
  const { crx, receipt } = release();
  Object.assign(runtime.config.env, {
    PATEAT: { type: "json", value: receipt },
    ASSETS: { type: "worker", worker: "recludat-vault" },
    VAULT: { type: "worker", worker: "recludat-vault", exportName: "PateatHost" },
  });
  const contents = await readFile(new URL("vault.fixture.mjs", import.meta.url), "utf8");
  return {
    config: {
      name: "recludat-vault",
      compatibilityDate: "2026-12-17",
      env: { CRX: { type: "text", value: crx.toString("base64") } },
      manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents } } },
    },
  };
}

async function connected(t, { pateat = false } = {}) {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const keys = { keys: [{ ...(await exportJWK(publicKey)), kid: "test", alg: "RS256" }] };
  const [front, back] = await Promise.all([
    built("mcp", () => Response.json(keys)),
    built("runtime"),
  ]);
  const { Task } = back.config.exports;
  const guest = JSON.parse(
    await readFile(
      new URL(
        `.cloudflare/output/v1/containers/${Task.container}/container.config.json`,
        import.meta.url,
      ),
      "utf8",
    ),
  );
  assert.equal(guest.schedulingPolicy, "durable-object");
  assert.deepEqual(guest.ssh, { enabled: false });
  // A deployment names an image by its digest. Docker knows it only by its tag.
  const images = await Promise.all(
    Object.entries(guest.images).map(async ([name, { localReference: tag }]) => ({
      name,
      image: `lustret@${await docker("image", "inspect", "--format", "{{.Id}}", tag)}`,
      tag,
    })),
  );
  Task.container = { images: images.map(({ name, image }) => ({ name, image })) };

  const directory = await mkdtemp(join(tmpdir(), "lustret-built-"));
  const socket = join(directory, "docker.sock");
  const relay = await engine(socket, new Map(images.map(({ image, tag }) => [image, tag])));
  let server;
  t.after(async () => {
    try {
      await server?.dispose();
    } finally {
      await relay.close().finally(() => rm(directory, { recursive: true }));
    }
  });
  server = new Miniflare({
    cf: false,
    containerEngine: `unix://${socket}`,
    workers: [front, back, network, ...(pateat ? [await managed(back)] : [])],
  });

  const jwt = await new SignJWT({ type: "app" })
    .setProtectedHeader({ alg: "RS256", kid: "test" })
    .setIssuer(settings.ACCESS_ISSUER)
    .setAudience(settings.ACCESS_AUDIENCE)
    .setSubject(settings.OWNER_SUBJECT)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
  const client = new Client(
    { name: "test", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`https://${settings.MCP_HOST}/mcp`), {
      requestInit: { headers: { "cf-access-jwt-assertion": jwt } },
      fetch: (url, init) => server.dispatchFetch(url, init),
    }),
  );
  t.after(() => client.close());
  const use = async (name, args) => {
    const { content, isError } = await client.callTool({ name, arguments: args });
    assert.equal(isError, false, content[0].text);
    return { ...JSON.parse(content[0].text), images: content.slice(1) };
  };
  const guests = () => [...relay.created].filter(([name]) => !name.endsWith("-proxy"));
  // What a client does with a link. It sends no login.
  const send = (url, init) => server.dispatchFetch(url, init);
  // What the synthetic vault was asked.
  const asked = async () => {
    const vault = await server.getWorker("recludat-vault");
    return (await vault.fetch("https://vault.example.test/")).json();
  };
  return { use, guests, send, asked };
}

const limit = { timeout: 90_000 };

test("a task opens without a Container", limit, async (t) => {
  const { use, guests } = await connected(t);
  assert.deepEqual((await use("list_profiles", {})).profiles, []);
  const { task } = await use("open_session", {});
  assert.equal((await use("status", { task })).browser, "not_started");
  assert.deepEqual(guests(), []);
});

test("Chrome in the image serves one profile to two tasks", limit, async (t) => {
  const { use, guests } = await connected(t);
  async function visit(heading) {
    const { task, next: operation } = await use("open_session", { profile: "shop" });
    const { result, tabs, images } = await use("execute", {
      task,
      operation,
      script: `await page.evaluate(() => {
  document.title = "Order";
  document.body.innerHTML = "<h1>${heading}</h1>";
});
return [await page.textContent("h1"), await page.screenshot()];`,
    });
    assert.equal(images[0].mimeType, "image/png");
    assert.match(result.text, new RegExp(heading, "u"));
    assert.equal(tabs.at(-1).title, "Order");
    assert.equal((await use("list_profiles", {})).profiles[0].busy, true);
    assert.equal((await use("close_session", { task })).closed, true);
    assert.equal((await use("list_profiles", {})).profiles[0].busy, false);
  }
  await visit("First");
  await visit("Second");
  // The second one starts from the copy that the first one left.
  const [[, first], [, second]] = guests();
  assert.match(first, /^lustret@sha256:/u);
  assert.match(second, /^workerd-container-snap-/u);
});

test("a client's files reach Chrome and its downloads reach the client", limit, async (t) => {
  const { use, send } = await connected(t);
  const { task, next } = await use("open_session", { profile: "shop" });
  const note = "synthetic upload";
  const upload = await use("create_upload", { task, name: "請求 1.txt", bytes: note.length });
  assert.equal((await send(upload.url, { method: "PUT", body: "too short" })).status, 400);
  assert.equal((await send(upload.url, { method: "PUT", body: note })).status, 201);
  assert.equal((await send(upload.url, { method: "PUT", body: note })).status, 409);
  const save = await use("execute", {
    task,
    operation: next,
    // Longer than one part, so that Chrome's rename follows a multipart upload.
    script: `await page.evaluate(() => {
  document.body.innerHTML = "<a id=save download='結果 1.txt'>Save</a><input type=file>";
  const large = new Blob(["synthetic ".repeat(1_000_000)]);
  document.querySelector("a").href = URL.createObjectURL(large);
});
await page.click("#save");
await page.screenshot({ path: "/files/out/shot.png" });
const attached = [];
for (const path of ["/files/out/shot.png", ${JSON.stringify(upload.path)}]) {
  await page.setInputFiles("input", path);
  attached.push(await page.evaluate(async () => {
    const [file] = document.querySelector("input").files;
    return [file.name, file.type === "text/plain" ? await file.text() : ""];
  }));
}
return JSON.stringify(attached);`,
  });
  assert.deepEqual(JSON.parse(save.result.text), [
    ["shot.png", ""],
    ["請求 1.txt", note],
  ]);
  let { files } = save;
  const listed = () => files.map(({ name }) => name).toSorted();
  // The script can end before the download does.
  for (let left = 50; listed().length < 2 && left > 0; left -= 1) {
    // oxlint-disable-next-line no-await-in-loop -- Ask again until it is there.
    ({ files } = await use("status", { task }));
  }
  assert.deepEqual(listed(), ["shot.png", "結果 1.txt"]);
  const { file, bytes } = files.find(({ name }) => name !== "shot.png");
  assert.equal(bytes, 10_000_000);
  // The copy of the profile is taken without the mount.
  assert.equal((await use("close_session", { task })).closed, true);
  const { url, name } = await use("create_download", { task, file });
  assert.equal(name, "結果 1.txt");
  const download = await send(url);
  assert.equal(download.headers.get("content-disposition"), "attachment");
  assert.equal(download.headers.get("content-length"), "10000000");
  assert((await download.text()) === "synthetic ".repeat(1_000_000));
  assert.equal((await send(`${url}x`)).status, 404);
  assert.equal((await send(url, { method: "PUT", body: "" })).status, 405);
  // The host serves no tool, and the host of the tools serves no file.
  assert.equal((await send(`https://${settings.FILES_HOST}/mcp`)).status, 404);
  assert.equal((await send(url.replace(settings.FILES_HOST, settings.MCP_HOST))).status, 404);
});

test("Chrome reaches public sites through the network Worker", limit, async (t) => {
  const { use } = await connected(t);
  const { task, next: operation } = await use("open_session", {});
  const { result } = await use("execute", {
    task,
    operation,
    // Chrome warns before it opens a page over HTTP, so ask from the blank one.
    script: `return JSON.stringify(await page.evaluate(() => {
  const read = (address) => fetch(address).then((site) => site.text(), () => "failed");
  const live = new Promise((resolve, reject) => {
    const socket = new WebSocket("ws://live.example.com/");
    socket.onmessage = ({ data }) => resolve(data);
    socket.onerror = reject;
  });
  const large = "synthetic ".repeat(300_000);
  const echo = fetch("http://upload.example.com/", { method: "POST", body: large })
    .then((site) => site.text()).then((text) => text === large);
  return Promise.all([
    echo, read("http://shop.example.com/"), live,
    read("http://www.own.example.com/"), read("http://192.0.2.1/"),
  ]);
}));`,
  });
  assert.deepEqual(JSON.parse(result.text), [
    true,
    "<h1>shop.example.com:80</h1>",
    "live.example.com:80",
    "failed",
    "failed",
  ]);
  await use("close_session", { task });
});

test("only the managed extension reaches the vault, for its own launch", limit, async (t) => {
  const { use, asked } = await connected(t, { pateat: true });
  const { task, next: operation } = await use("open_session", {});
  const { result } = await use("execute", {
    task,
    operation,
    // The script itself, a page and the extension's own frame in a page.
    script: `const url = "http://pateat.invalid/vault";
const init = {
  method: "POST", body: '{"op":"scan","previous":"forged"}',
  headers: { origin: "chrome-extension://${id}" },
};
const send = ([to, options]) => fetch(to, options).then(({ ok }) => ok, () => false);
const attempts = [
  () => fetch(url, init).then(({ ok }) => ok),
  () => page.evaluate(send, [url, init]),
  async () => {
    await page.goto("http://shop.example.com/").catch(() => {});
    await page.evaluate(async (src) => {
      const frame = document.createElement("iframe");
      const loaded = new Promise((resolve) => { frame.onload = resolve; });
      frame.src = src;
      document.documentElement.append(frame);
      await loaded;
    }, "chrome-extension://${id}/frame.html");
    const frame = page.frames().find((one) => one.url().startsWith("chrome-extension:"));
    return frame.evaluate(send, [url, init]);
  },
];
const results = [];
for (const attempt of attempts) {
  try { results.push(await attempt()); } catch { results.push("refused"); }
}
return JSON.stringify(results);`,
  });
  // browse adds a line about the page that was opened.
  assert.deepEqual(JSON.parse(result.text.split("\n", 1)[0]), ["refused", false, "refused"]);
  await use("close_session", { task });
  const calls = await asked();
  const [[session, body], end] = calls;
  const { launchId, ...account } = session;
  assert.deepEqual(account, { userId: "synthetic user", keyGeneration: "synthetic generation" });
  assert.deepEqual(body, {
    op: "scan",
    previous: null,
    account: { connectionId: "primary", ...account, region: "eu" },
  });
  assert.deepEqual(end, ["end", launchId]);
  assert.equal(calls.length, 2);
});
