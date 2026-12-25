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

const dialog = "/api/file-dialog/[0-9a-f]{32}";
// All that a page that acts can ask for files, and whether the answer is a file.
const transfers = [
  ["GET", "/api/file-manager/browse", false],
  ["POST", "/api/file-manager/mkdir", false],
  ["GET", "/api/file-manager/zip", true],
  ["GET", "/api/files/.+", true],
  ["POST", "/api/upload", false],
  ["POST", `${dialog}/(?:upload|answer)`, false],
  ["GET", `${dialog}/file`, true],
].map(([method, path, file]) => ({ method, path: new RegExp(`^${path}$`, "u"), file }));
// Selkies' page sends a larger file in parts of this size.
const partLimit = 64 * 1024 * 1024;
const upload = [
  "content-type",
  ...["path", "id", "offset", "total", "final"].map((name) => `x-upload-${name}`),
];

// A small file comes whole. As the only part of a larger one it has its length in
// a header, and Selkies refuses it if less arrives.
const whole = (length) => ({
  "x-upload-id": crypto.randomUUID(),
  "x-upload-offset": "0",
  "x-upload-total": length,
  "x-upload-final": "1",
});

const encoded = (name) =>
  encodeURIComponent(name).replaceAll(/['()*]/gu, (sign) => `%${sign.codePointAt(0).toString(16)}`);

// A file that the owner sends to the browser or gets from it, or null for any
// other path. ask passes on the request to Selkies in the guest, which can answer
// anything. So a file is only ever saved, and the rest is only ever data.
export async function deskTransfer(path, request, ask) {
  const found = transfers.filter((one) => one.path.test(path));
  if (!found.length) return null;
  const route = found.find(({ method }) => method === request.method);
  if (!route)
    return new Response(null, {
      status: 405,
      headers: { Allow: found.map(({ method }) => method).join() },
    });
  const { origin, searchParams } = new URL(request.url);
  const query = searchParams.get("path");
  const sent = { query };
  if (route.method === "POST") {
    if (request.headers.get("origin") !== origin) return new Response(null, { status: 403 });
    const length = request.headers.get("content-length");
    if (length === null) return new Response(null, { status: 411 });
    if (!(Number(length) <= partLimit)) return new Response(null, { status: 413 });
    const given = upload.map((name) => [name, request.headers.get(name)]);
    const headers = Object.fromEntries(given.filter(([, value]) => value !== null));
    const only = path.endsWith("/upload") && !("x-upload-id" in headers);
    sent.init = {
      method: "POST",
      headers: { ...headers, ...(only && whole(length)) },
      body: request.body,
      duplex: "half",
    };
  }
  const answer = await ask(sent);
  if (!route.file || answer.status !== 200) {
    const text = await answer.json().catch(() => null);
    const refused = answer.status >= 400 && answer.status < 500;
    const status = answer.ok || refused ? answer.status : 502;
    return Response.json(text, { status });
  }
  const parts = (query ?? decodeURIComponent(path)).split("/");
  const name = query === null ? parts.at(-1) : `${parts.at(-1) || "files"}.zip`;
  const headers = {
    "Content-Type": "application/octet-stream",
    "Content-Disposition": `attachment; filename*=UTF-8''${encoded(name)}`,
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Cross-Origin-Resource-Policy": "same-origin",
  };
  return new Response(answer.body, { headers });
}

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
