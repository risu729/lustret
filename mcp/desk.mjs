import pinned from "./desk.json" with { type: "json" };

// The page of Selkies connects to this path below its own.
export const socket = "/api/websockets";
const state = "/api/status";

const scripts = pinned.inline.map((digest) => `'${digest}'`).join(" ");
const policy = (host) =>
  [
    "default-src 'none'",
    `script-src 'self' ${scripts} 'wasm-unsafe-eval' blob:`,
    "worker-src blob:",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src blob:",
    "font-src 'self' data:",
    "manifest-src 'self'",
    `connect-src 'self' blob: wss://${host}`,
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'self'",
  ].join("; ");

// One file of Selkies' page. ask gets it from the guest, where sites run, and
// its scripts act with the owner's login. So only the files that pin-desk.mjs
// has recorded pass, and only with that content.
export async function deskFile(path, ask, host, files = pinned.files) {
  const [type, digest] = Object.hasOwn(files, path) ? files[path] : [];
  if (!type && path !== state) return new Response(null, { status: 404 });
  const answer = await ask();
  if (answer.status !== 200)
    return new Response(null, { status: answer.status === 404 ? 404 : 502 });
  const headers = {
    "Content-Security-Policy": policy(host),
    "Cross-Origin-Resource-Policy": "same-origin",
  };
  if (path === state) return Response.json(await answer.json(), { headers });
  const body = await answer.arrayBuffer();
  const found = new Uint8Array(await crypto.subtle.digest("SHA-256", body)).toHex();
  if (found !== digest) return new Response(null, { status: 502 });
  return new Response(body, { headers: { "Content-Type": type, ...headers } });
}
