// Run both built Workers and the built image together, with the names, exports
// and bindings of their deployment configurations. The build and the upload's
// dry run do not compare those with the code.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { Miniflare } from "miniflare";
import { docker, engine } from "./engine.mjs";

const settings = {
  MCP_HOST: "mcp.example.test",
  ACCESS_ISSUER: "https://owner-test.cloudflareaccess.com",
  ACCESS_AUDIENCE: "test-app",
  OWNER_SUBJECT: "test-user",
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
  const env = Object.entries(config.env ?? {}).map(([name, binding]) => [
    name,
    binding.type === "secret" ? { type: "text", value: settings[name] } : binding,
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

async function connected(t) {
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
    workers: [front, back],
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
  return { use, guests };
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
