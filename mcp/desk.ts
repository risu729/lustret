import type { Env } from "./env.ts";

// The page of Selkies connects to this path below its own.
export const socket = "/api/websockets";
const state = "/api/status";

const policy = (host: string, inline: string[]) =>
  [
    "default-src 'none'",
    `script-src 'self' ${inline.map((digest) => `'${digest}'`).join(" ")} 'wasm-unsafe-eval' blob:`,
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
const allowed: [method: string, path: string, file: boolean][] = [
  ["GET", "/api/file-manager/browse", false],
  ["POST", "/api/file-manager/mkdir", false],
  ["GET", "/api/file-manager/zip", true],
  ["GET", "/api/files/.+", true],
  ["POST", "/api/upload", false],
  ["POST", `${dialog}/(?:upload|answer)`, false],
  ["GET", `${dialog}/file`, true],
];
const transfers = allowed.map(([method, path, file]) => ({
  method,
  path: new RegExp(`^${path}$`, "u"),
  file,
}));
// Selkies' page sends a larger file in parts of this size.
const partLimit = 64 * 1024 * 1024;
const digits = /^\d{1,15}$/u;
const upload = [
  "content-type",
  ...["path", "id", "offset", "total", "final"].map((name) => `x-upload-${name}`),
];

// A small file comes whole. As the only part of a larger one it has its length in
// a header, and Selkies refuses it if less arrives.
const whole = (length: string) => ({
  "x-upload-id": crypto.randomUUID(),
  "x-upload-offset": "0",
  "x-upload-total": length,
  "x-upload-final": "1",
});

const encoded = (name: string) =>
  encodeURIComponent(name).replaceAll(/['()*]/gu, (sign) => `%${sign.charCodeAt(0).toString(16)}`);

// The name for a file that the owner saves, or null for a path that is none.
function savedName(path: string, query: string | null) {
  if (query !== null) return `${query.split("/").at(-1) || "files"}.zip`;
  try {
    return decodeURIComponent(path).split("/").at(-1) ?? null;
  } catch {
    return null;
  }
}

/** A request to Selkies: the file that it asks for, and more than the path if it sends one. */
export interface Sent {
  query: string | null;
  init?: RequestInit;
}

type Page = Pick<Env, "ASSETS" | "DESK" | "MCP_HOST">;

// A file that the owner sends to the browser or gets from it, or null for any
// other path. ask passes on the request to Selkies in the guest, which can answer
// anything. So a file is only ever saved, and the rest is only ever data.
export async function deskTransfer(
  path: string,
  request: Request,
  ask: (sent: Sent) => Promise<Response>,
) {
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
  const saved = savedName(path, query);
  if (route.file && saved === null) return new Response(null, { status: 400 });
  const sent: Sent = { query };
  if (route.method === "POST") {
    if (request.headers.get("origin") !== origin) return new Response(null, { status: 403 });
    const length = request.headers.get("content-length");
    if (length === null) return new Response(null, { status: 411 });
    if (!digits.test(length)) return new Response(null, { status: 400 });
    if (Number(length) > partLimit) return new Response(null, { status: 413 });
    const headers: Record<string, string> = {};
    for (const name of upload) {
      const value = request.headers.get(name);
      if (value !== null) headers[name] = value;
    }
    const only = path.endsWith("/upload") && !("x-upload-id" in headers);
    // Node needs duplex for a body that is a stream. The types of Workers lack it.
    const streamed = { duplex: "half" };
    sent.init = {
      method: "POST",
      headers: { ...headers, ...(only && whole(length)) },
      body: request.body,
      ...streamed,
    };
  }
  const answer = await ask(sent);
  if (!route.file || saved === null || answer.status !== 200) {
    // These have no body, not even null as JSON.
    if (answer.status === 204 || answer.status === 205)
      return new Response(null, { status: answer.status });
    const text = await answer.json().catch(() => null);
    const refused = answer.status >= 400 && answer.status < 500;
    const status = answer.ok || refused ? answer.status : 502;
    return Response.json(text, { status });
  }
  const headers = {
    "Content-Type": "application/octet-stream",
    "Content-Disposition": `attachment; filename*=UTF-8''${encoded(saved)}`,
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Cross-Origin-Resource-Policy": "same-origin",
  };
  return new Response(answer.body, { headers });
}

// Selkies' page for one screen. Its scripts act with the owner's login, so it comes
// from this Worker's assets (desk-files.ts) and not from the guest, where sites
// run. ask gets the only other thing that it loads, the state of the screen.
export async function deskPage(path: string, ask: () => Promise<Response>, env: Page) {
  if (path === "/") {
    const { version, inline } = env.DESK;
    const page = await assetFile(`/desk/${version}/index.html`, env);
    page.headers.set("Content-Security-Policy", policy(env.MCP_HOST, inline));
    return page;
  }
  if (path !== state) return new Response(null, { status: 404 });
  const answer = await ask();
  if (answer.status !== 200)
    return new Response(null, { status: answer.status === 404 ? 404 : 502 });
  const shown = await answer.json().catch(() => undefined);
  return shown === undefined ? new Response(null, { status: 502 }) : Response.json(shown);
}

// A file of this Worker's assets.
export async function assetFile(path: string, env: Omit<Page, "DESK">) {
  const { status, headers, body } = await env.ASSETS.fetch(`https://${env.MCP_HOST}${path}`);
  if (status !== 200) return new Response(null, { status: 404 });
  return new Response(body, {
    headers: {
      "Content-Type": headers.get("content-type") ?? "application/octet-stream",
      "Cross-Origin-Resource-Policy": "same-origin",
    },
  });
}
