// Run the built Worker and the built image together, with the names, exports
// and bindings of their deployment configurations. The build and the upload's
// dry run do not compare those with the code.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, URL } from "node:url";
import { test } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { Miniflare } from "miniflare";
import { build, id, pack, release } from "../managed/release.fixture.ts";
import { verifyManaged } from "../managed/verify.ts";
import { docker, engine } from "./engine.ts";
import { type Local, OBJECTS_KEY, runtimeId, signer, tokens } from "./signer.fixture.ts";

const settings = {
  MCP_HOST: "mcp.example.test",
  ACCESS_ISSUER: "https://owner-test.cloudflareaccess.com",
  ACCESS_AUDIENCE: "test-app",
  OWNER_SUBJECT: "test-user",
  FILES_HOST: "files.example.test",
  OBJECTS_KEY,
};

// The local Workers runtime takes only JavaScript.
const plain = async (name: string) =>
  stripTypeScriptTypes(await readFile(new URL(name, import.meta.url), "utf8"));

const output = new URL("../.cloudflare/output/v1/", import.meta.url);
const workerOutput = new URL("workers/default/", output);

async function built(handler: (request: Request) => Response) {
  const [config, contents] = await Promise.all([
    readFile(new URL("worker.config.json", workerOutput), "utf8").then((text) => JSON.parse(text)),
    readFile(new URL("bundle/index.js", workerOutput), "utf8"),
  ]);
  assert.equal(config.workersDev, false);
  assert.equal(config.previewUrls, false);
  assert.equal(config.triggers, undefined);
  assert.equal(config.domains, undefined);
  const local = {
    secret: (name) => ({ type: "text", value: settings[name] }),
    "vpc-network": (_, { networkId }) => ({ type: "worker", worker: networkId }),
    "oidc-token": (_, { audience }) => tokens(audience, runtimeId),
  };
  const env = Object.entries<any>(config.env ?? {}).map(([name, binding]) => [
    name,
    local[binding.type]?.(name, binding) ?? binding,
  ]);
  return {
    config: {
      ...config,
      assets: {
        ...config.assets,
        directory: fileURLToPath(new URL("assets", workerOutput)),
        hasUserWorker: true,
      },
      env: Object.fromEntries(env),
      manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents } } },
    },
    dev: { outboundService: { type: "fetcher", handler } },
  };
}

// Stand for the account's virtual networks. The build for this test names the
// second one, see mise.toml.
const sites = await plain("sites.fixture.ts");
const networks = Object.entries({
  default: "cf1:network",
  second: "cf1:vnet:20000000-0000-4000-8000-000000000002",
}).map(([value, name]) => ({
  config: {
    name,
    compatibilityDate: "2026-12-17",
    env: { NAME: { type: "text", value } },
    manifest: {
      mainModule: "index.js",
      modules: { "index.js": { type: "esm", contents: sites } },
    },
  },
}));

const choice = "50000000-0000-4000-8000-000000000005";
// A small extension in place of managed Pateat, with the manifest that a release
// must have. It asks for the vault and its service as Pateat does and shows nothing.
// It reports a sign-in that waits in every tab that changes. Like Pateat it may not
// see the title of a blank page.
function synthetic() {
  const background = `const ask = async (body) => {
  const reply = await fetch("http://pateat.invalid/vault", {
    method: "POST", body: JSON.stringify(body), credentials: "omit", redirect: "error",
  });
  return reply.json();
};
const write = () => fetch("http://pateat.invalid/v1/settings?synthetic", {
  method: "POST", body: "{}", credentials: "omit", redirect: "error",
  headers: { "Content-Type": "application/json", "Pateat-Method": "PUT", Authorization: "Bearer x" },
});
ask({ op: "session" }).then((account) => ask({ op: "scan", previous: null, account })).then(write);
chrome.tabs.onUpdated.addListener(async (tab) => {
  const { accounts: named } = await ask({ op: "accounts" });
  const accounts = [{ id: "${choice}", name: "Synthetic", username: named[0] ?? null }];
  const notice = { site: "login.example", state: "choose_account", accounts };
  await ask({ op: "notice", tab, named, notice });
});`;
  const crx = pack(build({}, { background }));
  return { crx, receipt: verifyManaged(release(crx, Buffer.from("synthetic"))) };
}

// The release that the build contains, beside the files of the owner's pages.
async function pinned() {
  const assets = new URL("assets/", workerOutput);
  assert.deepEqual((await readdir(assets)).toSorted(), [
    "assets",
    "desk",
    "mcp",
    "pateat-managed.crx",
  ]);
  const [config, crx] = await Promise.all([
    readFile(new URL("worker.config.json", workerOutput), "utf8").then((text) => JSON.parse(text)),
    readFile(new URL("pateat-managed.crx", assets)),
  ]);
  const { value: receipt } = config.env.PATEAT;
  assert.equal(createHash("sha256").update(crx).digest("hex"), receipt.sha256);
  return { crx, receipt };
}

// Both Workers of the owner that managed Pateat needs, and the assets, as one Worker.
async function managed(worker, { crx, receipt }) {
  delete worker.config.assets;
  Object.assign(worker.config.env, {
    PATEAT: { type: "json", value: receipt },
    ASSETS: { type: "worker", worker: "recludat" },
    SERVICE: { ...worker.config.env.SERVICE, worker: "recludat" },
  });
  const contents = await plain("vault.fixture.ts");
  return {
    config: {
      name: "recludat",
      compatibilityDate: "2026-12-17",
      env: { CRX: { type: "text", value: crx.toString("base64") } },
      manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents } } },
    },
  };
}

// Names the step of a cleanup that never ends. Vitest itself tells only the test.
async function within<Result>(what: string, work: Promise<Result> | Result) {
  const late = Promise.withResolvers<never>();
  const timer = setTimeout(() => late.reject(new Error(`${what} did not come`)), 20_000);
  try {
    return await Promise.race([work, late.promise]);
  } finally {
    clearTimeout(timer);
  }
}

// pateat is a release to install. Without one Chrome starts without Pateat.
async function connected(t, { pateat = null } = {}) {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const keys = { keys: [{ ...(await exportJWK(publicKey)), kid: "test", alg: "RS256" }] };
  const worker = await built(({ url }) => {
    assert.equal(url, `${settings.ACCESS_ISSUER}/cdn-cgi/access/certs`);
    return Response.json(keys);
  });
  const { Task } = worker.config.exports;
  const guest = JSON.parse(
    await readFile(new URL(`containers/${Task.container}/container.config.json`, output), "utf8"),
  );
  assert.equal(guest.schedulingPolicy, "durable-object");
  assert.deepEqual(guest.ssh, { enabled: false });
  // A deployment names an image by its digest. Docker knows it only by its tag.
  const images = await Promise.all(
    Object.entries<{ localReference: string }>(guest.images).map(
      async ([name, { localReference: tag }]) => ({
        name,
        image: `lustret@${await docker("image", "inspect", "--format", "{{.Id}}", tag)}`,
        tag,
      }),
    ),
  );
  // The same image under another digest stands for the one of a later release.
  const later = images.map((given) => ({ ...given, image: `lustret@sha256:${"0".repeat(64)}` }));

  const directory = await mkdtemp(join(tmpdir(), "lustret-built-"));
  const socket = join(directory, "docker.sock");
  const relay = await engine(
    socket,
    new Map([...images, ...later].map(({ image, tag }) => [image, tag])),
  );
  let server: Miniflare;
  t.onTestFinished(async () => {
    try {
      await within("The end of the Worker", server?.dispose());
    } finally {
      await within("The end of the relay", relay.close()).finally(() =>
        rm(directory, { recursive: true }),
      );
    }
  });
  const parts = ["PATEAT", "VAULT", "VAULT_TOKEN", "SERVICE", "SERVICE_TOKEN"];
  if (!pateat) for (const part of parts) delete worker.config.env[part];
  const vaults = pateat ? [await managed(worker, pateat)] : [];
  async function serve(list) {
    await server?.dispose();
    Task.container = { images: list.map(({ name, image }) => ({ name, image })) };
    server = new Miniflare({
      cf: false,
      containerEngine: `unix://${socket}`,
      resourcePersistencePath: join(directory, "storage"),
      workers: [worker, ...networks, signer, ...vaults] as Local[],
    });
  }
  await serve(images);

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
      fetch: ((url: string, init: object) =>
        server.dispatchFetch(url, init)) as unknown as typeof fetch,
    }),
  );
  t.onTestFinished(() => within("The end of the client", client.close()));
  // A reply that asks for a person is marked as an error, so that no agent goes on.
  const use = async (name: string, args: Record<string, unknown>, person = false) => {
    const reply = await client.callTool({ name, arguments: args });
    const { content, isError } = reply as { content: any[]; isError: boolean };
    assert.equal(isError, person, content[0].text);
    return { ...JSON.parse(content[0].text), images: content.slice(1) };
  };
  const guests = () => [...relay.created].filter(([name]) => !name.endsWith("-proxy"));
  // What a client does with a link. It sends no login.
  const send = (url: string, init?: object) =>
    within(`The answer of ${url}`, server.dispatchFetch(url, init));
  // What the owner's page asks. A path that starts a WebSocket needs its origin.
  const visit = (path, headers = {}, init = {}, host = settings.MCP_HOST) =>
    send(`https://${host}${path}`, {
      ...init,
      headers: { "cf-access-jwt-assertion": jwt, ...headers },
    });
  // What the synthetic vault was asked.
  const asked = async () => {
    const vault = (await server.getWorker("recludat")) as unknown as Fetcher;
    return (await vault.fetch("https://vault.example.test/")).json() as Promise<any[]>;
  };
  return { use, guests, send, visit, asked, update: () => serve(later) };
}

const limit = { timeout: 90_000 };
const sum = (data) => createHash("sha256").update(data).digest("hex");

test("a task that is closed unused leaves nothing of its browser", limit, async (t) => {
  const { use, guests } = await connected(t);
  assert.deepEqual((await use("list_profiles", {})).profiles, []);
  const { task, profile } = await use("open_session", { newProfile: "Shop" });
  assert.equal((await use("status", { task })).browser, "not_started");
  while (!guests().length)
    // oxlint-disable-next-line no-await-in-loop -- The limit of the test ends this.
    await sleep(100);
  assert.equal((await use("close_session", { task })).closed, true);
  const next = await use("open_session", { profile });
  const script =
    "return 'sees ' + await page.evaluate(() => navigator.webdriver + ' ' + innerHeight);";
  const { result } = await use("execute", { task: next.task, operation: next.next, script });
  assert.equal(result.loginsLost, undefined);
  // A site cannot tell by this value that Chrome is controlled, and no bar that
  // warns of the flag for it takes a part of the page.
  const [, webdriver, height] = /sees (\w+) (\d+)/u.exec(result.text);
  assert.equal(webdriver, "false");
  assert.ok(Number(height) > 960, height);
  await use("close_session", { task: next.task });
  // The second one started before its script too, and not again for that.
  assert.deepEqual(
    guests().map(([, image]) => image.split(":")[0]),
    ["lustret@sha256", "lustret@sha256"],
  );
});

test("Chrome in the image serves one profile to two tasks", limit, async (t) => {
  const { use, guests } = await connected(t);
  async function visit(heading, which) {
    const { task, next: operation, profile } = await use("open_session", which);
    const { result, tabs, images, next } = await use("execute", {
      task,
      operation,
      script: `await page.evaluate(() => {
  document.title = "Order";
  document.body.innerHTML = "<h1>${heading}</h1><button>Pay</button>";
});
await snapshot();
const note = "/tmp/left/note.txt";
let left = "nothing left";
try {
  left = await files.read(note);
} catch {}
await files.write(note, "a note for the next task");
const colored = await page.evaluate(() => {
  const draw = document.createElement("canvas").getContext("2d");
  draw.font = "32px sans-serif";
  draw.fillText("😀", 0, 40);
  const { data } = draw.getImageData(0, 0, 64, 64);
  return data.some((value, at) => at % 4 === 0 && value !== data[at + 2]);
});
return [await page.textContent("h1"), await page.screenshot(), left, colored ? "emoji in color" : "no emoji"];`,
    });
    assert.match(result.text, /nothing left/u);
    // Chrome found the emoji font.
    assert.match(result.text, /emoji in color/u);
    assert.equal(images[0].mimeType, "image/png");
    assert.match(result.text, new RegExp(heading, "u"));
    assert.equal(tabs.at(-1).title, "Order");
    // The next script goes on in the same tab, with the refs of the snapshot.
    const script = "return await ref('e1').textContent();";
    const second = await use("execute", { task, operation: next, script });
    assert.match(second.result.text, /Pay/u);
    assert.deepEqual(second.tabs, tabs);
    assert.equal((await use("list_profiles", {})).profiles[0].busy, true);
    assert.equal((await use("close_session", { task })).closed, true);
    assert.equal((await use("list_profiles", {})).profiles[0].busy, false);
    return profile;
  }
  const profile = await visit("First", { newProfile: "Shop" });
  await visit("Second", { profile });
  // The second one starts from the copy that the first one left.
  const [[, first], [, second]] = guests();
  assert.match(first, /^lustret@sha256:/u);
  assert.match(second, /^workerd-container-snap-/u);
});

test("a profile moves into the image of a later release", limit, async (t) => {
  const { use, guests, update } = await connected(t);
  async function visit(which) {
    const { task, next: operation, profile } = await use("open_session", which);
    const { result } = await use("execute", { task, operation, script: "return page.url();" });
    await use("close_session", { task });
    return { result, profile };
  }
  const { profile } = await visit({ newProfile: "Shop" });
  await update();
  // The move compares both sides, so this means that it was complete.
  assert.equal((await visit({ profile })).result.loginsLost, undefined);
  const [[, old], ...others] = guests();
  assert.match(old, /^lustret@sha256:/u);
  const kinds = others.map(([, image]) => image.replace(/-[0-9a-f-]+(?::latest)?$/u, ""));
  assert.deepEqual(kinds.toSorted(), [
    `lustret@sha256:${"0".repeat(64)}`,
    "workerd-container-snap",
  ]);
});

test("a client's files reach Chrome and its downloads reach the client", limit, async (t) => {
  const { use, send } = await connected(t);
  const { task, next } = await use("open_session", { newProfile: "Shop" });
  const note = "synthetic upload";
  const upload = await use("create_upload", { task, name: "請求 1.txt", bytes: note.length });
  assert.equal((await send(upload.url, { method: "PUT", body: "too short" })).status, 400);
  assert.equal((await send(upload.url, { method: "PUT", body: note })).status, 201);
  assert.equal((await send(upload.url, { method: "PUT", body: note })).status, 409);
  const save = await use("execute", {
    task,
    operation: next,
    // Longer than one part, so that the guest sends several.
    script: `await page.evaluate(() => {
  document.body.innerHTML = "<a id=save download='結果 1.txt'>Save</a><input type=file>";
  const numbers = Uint32Array.from({ length: 10_000_000 }, (_, index) => index);
  const large = new Blob([numbers]);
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
  assert.equal(bytes, 40_000_000);
  assert.equal((await use("close_session", { task })).closed, true);
  const { url, name } = await use("create_download", { task, file });
  assert.equal(name, "結果 1.txt");
  const download = await send(url);
  assert.equal(download.headers.get("content-disposition"), "attachment");
  assert.equal(download.headers.get("content-length"), "40000000");
  const numbers = Uint32Array.from({ length: 10_000_000 }, (_, index) => index);
  assert.equal(sum(Buffer.from(await download.arrayBuffer())), sum(Buffer.from(numbers.buffer)));
  assert.equal((await send(`${url}x`)).status, 404);
  assert.equal((await send(url, { method: "PUT", body: "" })).status, 405);
  // The host serves no tool, and the host of the tools asks for a login first.
  assert.equal((await send(`https://${settings.FILES_HOST}/mcp`)).status, 404);
  assert.equal((await send(url.replace(settings.FILES_HOST, settings.MCP_HOST))).status, 401);
  // Many guesses from one address stop before the list of links. The limit
  // counts whole minutes, and these are too many for two of them.
  const guess = `https://${settings.FILES_HOST}/${"0".repeat(64)}`;
  const guesses = await Promise.all(Array.from({ length: 130 }, () => send(guess)));
  const answers = new Set(guesses.map(({ status }) => status));
  assert.deepEqual(answers, new Set([404, 429]));
});

// Chrome's own settings page deletes the data. No other test runs the script there.
test("Chrome deletes the data of one site only", limit, async (t) => {
  const { use } = await connected(t);
  const { task, next: first } = await use("open_session", {});
  const read = `await page.evaluate(() => [document.cookie, localStorage.getItem("kept")])`;
  const look = (write = "") => `const found = [];
for (const site of ["shop.example.com", "other.example.net"]) {
  await page.goto("http://" + site + "/");
  ${write}
  found.push(${read});
}
return JSON.stringify(found);`;
  const write = `await page.evaluate(() => {
  document.cookie = "kept=yes; max-age=9000";
  localStorage.setItem("kept", "yes");
});`;
  const seeded = await use("execute", { task, operation: first, script: look(write) });
  const data = ["kept=yes", "yes"];
  assert.deepEqual(JSON.parse(seeded.result.text.split("\n")[0]), [data, data]);
  const confirm = "example.com";
  const site = `shop.${confirm}`;
  const cleared = await use("clear_site_data", { task, operation: seeded.next, site, confirm });
  assert.equal(cleared.operation.failed, false);
  const { result } = await use("execute", { task, operation: cleared.next, script: look() });
  assert.deepEqual(JSON.parse(result.text.split("\n")[0]), [["", null], data]);
  await use("close_session", { task });
});

test("Chrome reaches sites by name through the network of its task", limit, async (t) => {
  const { use, update } = await connected(t);
  const { task, next: operation } = await use("open_session", {});
  const { result, next } = await use("execute", {
    task,
    operation,
    script: `const pages = await page.evaluate(() => {
  const read = (address) => fetch(address).then((site) => site.text());
  const live = new Promise((resolve, reject) => {
    const socket = new WebSocket("ws://live.example.com/");
    socket.onmessage = ({ data }) => resolve(data);
    socket.onerror = reject;
  });
  const large = "synthetic ".repeat(300_000);
  const echo = fetch("http://upload.example.com/", { method: "POST", body: large })
    .then((site) => site.text()).then((text) => text === large);
  return Promise.all([
    echo, read("http://shop.example.com/"), live, read("http://192.0.2.1:8080/"),
  ]);
});
return JSON.stringify(pages);`,
  });
  assert.deepEqual(JSON.parse(result.text), [
    true,
    "<h1>default shop.example.com:80</h1>",
    "default live.example.com:80",
    "<h1>default 192.0.2.1:8080</h1>",
  ]);
  // Without the policy Chrome asks first. The reply also describes the new page.
  const script = `await page.goto("http://shop.example.com/");
return page.locator("h1").textContent();`;
  const opened = await use("execute", { task, operation: next, script });
  assert.match(opened.result.text, /default shop\.example\.com:80/u);
  await use("close_session", { task });
  const other = await use("open_session", { network: "second" });
  // New objects start another browser for the same task.
  await update();
  const moved = await use("execute", { task: other.task, operation: other.next, script });
  assert.match(moved.result.text, /second shop\.example\.com:80/u);
  await use("close_session", { task: other.task });
});

// Resolves with a message that fits. The error keeps the line that waited and the
// last text, because the limit of the test names neither.
function heard(socket, fits) {
  const { promise, resolve, reject } = Promise.withResolvers<any>();
  const missed = new Error("The expected message did not come");
  const timer = setTimeout(() => reject(missed), 30_000);
  socket.addEventListener("message", ({ data }) => {
    if (typeof data === "string") missed.cause = data.slice(0, 1000);
    if (!fits(data)) return;
    clearTimeout(timer);
    resolve(data);
  });
  return promise;
}

// A page of the owner in the browser of a task whose script asks for a person.
async function helped(t, script) {
  const server = await connected(t);
  const { use, visit } = server;
  const { task, next: operation } = await use("open_session", {});
  const asked = await use("execute", { task, operation, script }, true);
  const { origin, pathname: path } = new URL(asked.takeover);
  const connect = async (rest, first = null) => {
    const { webSocket } = await visit(path + rest, { upgrade: "websocket", origin });
    Object.assign(webSocket, { binaryType: "arraybuffer" });
    const message = first && heard(webSocket, first);
    webSocket.accept();
    await message;
    return webSocket;
  };
  // Selkies starts beside the browser and takes longer than the script.
  const page = await connect("/live", (text) => JSON.parse(text).screen !== null);
  const state = (fits) => heard(page, (text) => fits(JSON.parse(text)));
  const picture = async (kind) => {
    const socket = await connect(`/${kind}/api/websockets`);
    const pictures = heard(socket, (data) => data instanceof ArrayBuffer);
    socket.send("START_VIDEO");
    assert((await pictures).byteLength > 1000);
    return socket;
  };
  async function act() {
    const ready = state(({ hands }) => hands?.ready);
    page.send(JSON.stringify({ start: true }));
    const { hand } = JSON.parse(await ready).hands;
    return { hand, screen: await picture(`act/${hand}`) };
  }
  // Run a script in the same tab after the owner has left.
  async function goOn(after) {
    const left = state(({ note, startable }) => note === "returned" && startable);
    page.send(JSON.stringify({ return: true }));
    await left;
    const { next, tabs } = await use("status", { task });
    const { tab } = tabs.at(-1);
    return (await use("execute", { task, operation: next, tab, script: after })).result.text;
  }
  async function stop() {
    const stopped = state(({ browser }) => browser === "stopped");
    page.send(JSON.stringify({ stop: true }));
    await stopped;
  }
  return { ...server, task, origin, path, state, picture, act, goOn, stop };
}
const click = ["m,900,600,1,0", "m,900,600,0,0"];

test("the owner sees and uses the screen of Chrome in the image", limit, async (t) => {
  // Any click in the page reaches the field.
  const script = `await page.evaluate(() => {
  document.body.innerHTML = "<textarea style='position:fixed;inset:0;width:100%'></textarea>";
});
await handoff("Type something");`;
  const { use, visit, task, path, state, picture, act, goOn } = await helped(t, script);
  // Selkies' page and the files that it loads are of the release in the image.
  // Each text is read at once: undici cancels a body that waits here for the other
  // answer, as soon as Miniflare's own copy of the answer is garbage collected.
  const pages = [path, `${path}/look/`].map((one) => visit(one).then((answer) => answer.text()));
  const texts = await Promise.all(pages);
  const [own, desk] = texts.map((text) =>
    [...text.matchAll(/"(\/(?:assets|desk)\/[^"]+)"/gu)].map(([, file]) => file),
  );
  assert.deepEqual([own.length, desk.length > 5], [2, true]);
  const files = [...own, ...desk];
  const served = await Promise.all(files.map((file) => visit(file)));
  assert.deepEqual(new Set(served.map(({ status }) => status)), new Set([200]));
  assert.equal((await visit(`${path}/look/api/status`)).status, 200);
  // The package of managed Pateat is an asset too, but nobody gets it.
  const hosts = [settings.MCP_HOST, settings.FILES_HOST];
  const packages = await Promise.all(
    hosts.map((host) => visit("/pateat-managed.crx", {}, {}, host)),
  );
  assert.deepEqual(new Set(packages.map((answer) => answer.status)), new Set([404]));

  // Somebody who only looks types nothing.
  const looking = await picture("look");
  for (const input of [...click, "kd,120", "ku,120"]) looking.send(input);

  const { hand, screen } = await act();
  const typed = state(({ hands }) => hands?.typed);
  for (const input of [...click, "kd,104", "ku,104", "kd,105", "ku,105"]) screen.send(input);
  await typed;
  // Nothing tells when Chrome has the last key.
  await sleep(1000);
  const value = await goOn(`return page.evaluate(() => document.querySelector("textarea").value);`);
  assert.equal(value, "hi");
  assert.equal((await visit(`${path}/act/${hand}/api/status`)).status, 404);
  await use("close_session", { task });
});

test("the owner moves files through the screen, and no script waits for that", limit, async (t) => {
  const { use, visit, task, origin, path, act, goOn } = await helped(
    t,
    `await page.evaluate(() => {
  document.body.innerHTML = "<input type=file style='position:fixed;inset:0;width:100%;height:100%'>";
  window.cancelled = 0;
  document.querySelector("input").addEventListener("cancel", () => { window.cancelled += 1; });
});
await page.click("input");
await page.waitForFunction(() => window.cancelled === 1);
await page.screenshot({ path: "/files/out/a b.png" });
await handoff("Choose a file");`,
  );
  const { hand, screen } = await act();
  const files = `${path}/act/${hand}/api`;
  const saved = await visit(`${files}/files/a%20b.png`);
  assert.equal(saved.headers.get("content-type"), "application/octet-stream");
  assert.deepEqual([...new Uint8Array(await saved.arrayBuffer())].slice(1, 4), [80, 78, 71]);

  const asked = heard(screen, (data) => /"ask".*"file_dialog"/u.test(data));
  for (const input of click) screen.send(input);
  const [dialog] = /[0-9a-f]{32}/u.exec(await asked);
  const send = async (rest, body, headers = {}) => {
    const answer = await visit(files + rest, { origin, ...headers }, { method: "POST", body });
    assert.equal(answer.status, 200, await answer.text());
  };
  await send(`/file-dialog/${dialog}/upload`, "synthetic", { "x-upload-path": "c%20d.txt" });
  await send(
    `/file-dialog/${dialog}/answer`,
    JSON.stringify({ action: "open", paths: ["c d.txt"] }),
  );
  await send("/upload", "from outside", { "x-upload-path": "e.txt" });
  // A large file comes in parts, which Selkies joins.
  const large = crypto.getRandomValues(new Uint8Array(2 ** 16));
  const parts = [Buffer.concat(Array.from({ length: 160 }, () => large)), Buffer.from(large)];
  const total = parts[0].length + parts[1].length;
  const headers = { "x-upload-path": "f.bin", "x-upload-id": "synthetic" };
  await send("/upload", parts[0], {
    ...headers,
    "x-upload-offset": "0",
    "x-upload-total": String(total),
  });
  await send("/upload", parts[1], {
    ...headers,
    "x-upload-offset": String(parts[0].length),
    "x-upload-total": String(total),
    "x-upload-final": "1",
  });
  const back = await visit(`${files}/files/f.bin`);
  assert(Buffer.concat(parts).equals(Buffer.from(await back.arrayBuffer())));
  const list = (await (await visit(`${files}/file-manager/browse`)).json()) as {
    entries: { name: string }[];
  };
  assert.deepEqual(list.entries.map(({ name }) => name).toSorted(), ["a b.png", "e.txt", "f.bin"]);
  // A dialog that the owner leaves open must not wait for ever.
  const again = heard(screen, (data) => /"ask".*"file_dialog"/u.test(data));
  for (const input of click) screen.send(input);
  await again;
  // The site can still read the first file after Selkies has started anew.
  const text = await goOn(`await page.waitForFunction(() => window.cancelled === 2);
await page.click("input");
await page.waitForFunction(() => window.cancelled === 3);
return page.evaluate(async () => {
  const [file] = document.querySelector("input").files;
  return [file.name, await file.text()].join();
});`);
  assert.equal(text, "c d.txt,synthetic");
  const { files: kept } = await use("status", { task });
  assert.deepEqual(kept.map(({ name }) => name).toSorted(), ["a b.png", "e.txt", "f.bin"]);
  await use("close_session", { task });
});

test(
  "the next browser of a task has its files, and the copy between has none",
  limit,
  async (t) => {
    const { use, send, guests, task, stop } = await helped(
      t,
      `await page.screenshot({ path: "/files/out/結果 1.png" });
await handoff("Stop the browser");`,
    );
    const { files, next } = await use("status", { task });
    assert.deepEqual(
      files.map(({ name }) => name),
      ["結果 1.png"],
    );
    const upload = await use("create_upload", { task, name: "a.txt", bytes: 9 });
    assert.equal((await send(upload.url, { method: "PUT", body: "synthetic" })).status, 201);
    await stop();
    const again = await use("execute", {
      task,
      operation: next,
      script: `await page.evaluate(() => {
  document.body.innerHTML = "<input type=file multiple>";
});
await page.setInputFiles("input", ["/files/out/結果 1.png", ${JSON.stringify(upload.path)}]);
return page.evaluate(() => {
  const { files } = document.querySelector("input");
  return Array.from(files, ({ name, size }) => name + " " + size).join();
});`,
    });
    assert.equal(again.result.text, `結果 1.png ${files[0].bytes},a.txt 9`);
    // The same version keeps its ID.
    assert.deepEqual(again.files, files);
    const copy = guests().at(-1)[1];
    assert.match(copy, /^workerd-container-snap-/u);
    const folders = ["/files/in", "/files/out", "/var/lib/lustret/files"];
    const find = ["--user", "0:0", "--entrypoint", "/usr/bin/find", copy, ...folders];
    assert.equal(await docker("run", "--rm", "--network", "none", ...find), folders.join("\n"));
    await use("close_session", { task });
  },
);

test("only the managed extension reaches the vault and its service", limit, async (t) => {
  const { use, asked } = await connected(t, { pateat: synthetic() });
  const { task, next: operation } = await use("open_session", {});
  const ran = await use("execute", {
    task,
    operation,
    // Neither the script itself nor a page can ask in the extension's name.
    script: `const url = "http://pateat.invalid/vault";
const init = {
  method: "POST", body: '{"op":"scan","previous":"forged"}',
  headers: { origin: "chrome-extension://${id}" },
};
let own = "answer";
try { await fetch(url, init); } catch ({ message }) { own = message; }
const service = "http://pateat.invalid/v1/settings";
const get = { method: "POST", headers: { ...init.headers, "pateat-method": "GET" } };
const pages = await page.evaluate((all) => Promise.all(all.map(
  ([to, options]) => fetch(to, options).then(({ ok }) => ok, () => false))),
  [[url, init], [service, get], [service, { headers: get.headers }], [service, {}]]);
return JSON.stringify([own, pages]);`,
  });
  const [own, web] = JSON.parse(ran.result.text);
  assert.match(own, /^fetch is not available in execute/u);
  assert.deepEqual(web, [false, false, false, false]);
  // The number that the extension has for a tab is the one of the script's side.
  async function choose(args) {
    const { tabs, next } = await use("execute", {
      task,
      script: `await page.evaluate((title) => { document.title = title; }, "${args.operation}");`,
      ...args,
    });
    const { tab } = tabs.find(({ title }) => title === args.operation);
    let signIn;
    // The time limit of the test ends this.
    while (!signIn) {
      // oxlint-disable-next-line no-await-in-loop -- Ask again until it is there.
      const { tabs: now } = await use("status", { task });
      ({ signIn } = now.find((open) => open.tab === tab));
    }
    return { tab, next, username: signIn.accounts[0].username };
  }
  const { tab, ...first } = await choose({ operation: ran.next, tab: ran.tabs.at(-1).tab });
  assert.equal(first.username, null);
  const second = await choose({ operation: first.next, tab, accounts: [choice] });
  assert.equal(second.username, choice);
  await use("close_session", { task });
  const calls = await asked();
  const [[session, body], written, end] = calls;
  const { launchId, ...account } = session;
  // As in vault.fixture.ts.
  assert.deepEqual(account, {
    userId: "11111111-1111-4111-8111-111111111111",
    keyGeneration: "22222222-2222-4222-8222-222222222222",
  });
  assert.deepEqual(body, {
    op: "scan",
    previous: null,
    account: { connectionId: "primary", ...account, server: "cloud-eu" },
  });
  const headers = { "content-type": "application/json", "content-length": "2" };
  assert.deepEqual(written, ["PUT", "http://pateat.invalid/v1/settings?synthetic", headers, "{}"]);
  assert.deepEqual(end, ["end", launchId]);
  assert.equal(calls.length, 3);
});

test("the pinned Pateat signs in to a site in Chrome", limit, async (t) => {
  const { use, asked } = await connected(t, { pateat: await pinned() });
  const { task, next: operation } = await use("open_session", {});
  const opened = await use("execute", {
    task,
    operation,
    script: `await page.goto("http://login.example.com/");`,
  });
  // Pateat reports a login that ended, with its result.
  const report = "http://pateat.invalid/v1/recipes/synthetic/logins";
  const until = Date.now() + 45_000;
  let calls = [];
  while (!calls.some(([, url]) => url === report) && Date.now() < until) {
    // oxlint-disable-next-line no-await-in-loop -- Ask again until it is there.
    calls = await sleep(200).then(asked);
  }
  const [, , , ended] = calls.find(([, url]) => url === report) ?? [];
  // The calls tell how far Pateat came.
  assert(ended, JSON.stringify(calls));
  assert.equal(JSON.parse(ended).outcome, "authenticated", ended);
  const { result } = await use("execute", {
    task,
    operation: opened.next,
    script: `return page.textContent("#signed-in");`,
  });
  assert.match(result.text, /account=login\.username password=login\.password/u);
  await use("close_session", { task });
});
