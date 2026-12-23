// Run both built Workers together, with the names, exports and bindings of
// their deployment configurations. The build and the upload's dry run do not
// compare those with the code. Nothing starts a Container here.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { Miniflare } from "miniflare";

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

test("the built Workers reach each other", { timeout: 60_000 }, async (t) => {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const keys = { keys: [{ ...(await exportJWK(publicKey)), kid: "test", alg: "RS256" }] };
  const [front, back] = await Promise.all([
    built("mcp", () => Response.json(keys)),
    built("runtime"),
  ]);
  // Give the object the image names of its Container. No test starts one.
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
  Task.container = {
    images: Object.keys(guest.images).map((name) => ({
      name,
      image: `lustret-test@sha256:${"0".repeat(64)}`,
    })),
  };
  const server = new Miniflare({
    cf: false,
    containerEngine: "unix:///var/run/docker.sock",
    workers: [front, back],
  });
  t.after(() => server.dispose());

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
    assert.equal(isError, false);
    return JSON.parse(content[0].text);
  };
  assert.deepEqual(await use("list_profiles", {}), { profiles: [] });
  const { task: id } = await use("open_session", {});
  assert.equal((await use("status", { task: id })).browser, "not_started");
});
