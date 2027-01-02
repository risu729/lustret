// Cloudflare signs these tokens only for deployed Workers. This signer stands in
// for it with synthetic tokens. Whoever gets one only reads what it names.
import { SignJWT } from "jose";
import type { Miniflare } from "miniflare";

/** The settings of a Worker that runs here. */
export type Local = NonNullable<ConstructorParameters<typeof Miniflare>[0]["workers"]>[number];

export const runtimeId = "d".repeat(32);
// The key that a release makes for the calls to the Worker's own objects.
export const OBJECTS_KEY = "c".repeat(64);

const issue = (audience: string, worker: string) =>
  new SignJWT({ aud: audience, sub: `worker:${worker}` })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .sign(new Uint8Array(32));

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
