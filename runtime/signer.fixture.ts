// Cloudflare signs these tokens only for deployed Workers. This signer stands in
// for it with a synthetic key and synthetic IDs.
import assert from "node:assert/strict";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import type { Miniflare } from "miniflare";

/** The settings of a Worker that runs here. */
export type Local = NonNullable<ConstructorParameters<typeof Miniflare>[0]["workers"]>[number];

export const ids = {
  CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
  MCP_WORKER_ID: "b".repeat(32),
};
export const runtimeId = "d".repeat(32);
// The key that a release makes for the calls to the Worker's own objects.
export const OBJECTS_KEY = "c".repeat(64);
const issuer = `https://oidc.cloudflare.com/accounts/${ids.CLOUDFLARE_ACCOUNT_ID}`;
const { privateKey, publicKey } = await generateKeyPair("ES256");
const keys = [{ ...(await exportJWK(publicKey)), kid: "test", alg: "ES256", use: "sig" }];

interface Claims {
  key?: CryptoKey;
  [claim: string]: unknown;
}
export const issue = (
  audience: string | string[],
  worker: string,
  { key = privateKey as CryptoKey, ...claims }: Claims = {},
): Promise<string> => {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: issuer,
    aud: audience,
    sub: `worker:${worker}`,
    execution: "deployed",
    iat: now,
    nbf: now,
    exp: now + 300,
    ...claims,
  })
    .setProtectedHeader({ alg: "ES256", kid: "test", typ: "JWT" })
    .sign(key);
};

// The answer to a request for the signing keys, or undefined for any other one.
export function signingKeys(request) {
  if (request.url !== `${issuer}/.well-known/jwks.json`) return undefined;
  assert.equal(request.headers.get("authorization"), null);
  return Response.json({ keys });
}

const contents = `import { WorkerEntrypoint } from "cloudflare:workers";
export class Signer extends WorkerEntrypoint {
  async getToken() {
    const { audience, worker } = this.ctx.props;
    return (await fetch("https://signer.invalid/" + worker + "/" + audience)).text();
  }
}
export default { fetch: () => new Response(null, { status: 404 }) };`;
export const signer = {
  config: {
    name: "signer",
    compatibilityDate: "2026-12-17",
    manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents } } },
    exports: { Signer: { type: "worker" } },
  },
  dev: {
    outboundService: {
      type: "fetcher",
      async handler(request) {
        const [, worker, ...audience] = new URL(request.url).pathname.split("/");
        return new Response(await issue(audience.join("/"), worker));
      },
    },
  },
} as unknown as Local;
// The binding of a Worker with this ID, in place of its oidcToken binding.
export const tokens = (audience, worker) => ({
  type: "worker",
  worker: "signer",
  exportName: "Signer",
  props: { audience, worker },
});
