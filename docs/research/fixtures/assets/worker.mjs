import { openSupervisor } from "./runtime/guest.mjs";
import { prepareManaged } from "./runtime/managed-package.mjs";

// An independent expectation. No argument or option reaches an operating system.
const prefix = [
  "/usr/bin/setpriv",
  "--clear-groups",
  "--bounding-set=-all",
  "--inh-caps=-all",
  "--ambient-caps=-all",
  "--no-new-privs",
  "--",
  "/opt/lustret/role",
];

function fixedCall(argv, options, command, expected) {
  const args = [...prefix, ...command];
  return (
    Array.isArray(argv) &&
    argv.length === args.length &&
    args.every((value, i) => argv[i] === value) &&
    Object.keys(options).length === Object.keys(expected).length &&
    Object.entries(expected).every(
      ([name, value]) => Object.hasOwn(options, name) && options[name] === value,
    )
  );
}

async function supervisor() {
  const lease = new AbortController();
  let calls = 0,
    valid = false;
  const handle = {};
  const container = {
    async exec(argv, options) {
      calls++;
      valid = fixedCall(argv, options, ["supervisor"], {
        user: "10001:10001",
        cwd: "/",
        stdin: "pipe",
        stdout: "pipe",
        stderr: "ignore",
        signal: lease.signal,
      });
      return handle;
    },
  };
  const received = await openSupervisor(container, lease.signal);
  lease.abort();
  let interrupted = false;
  try {
    await openSupervisor(container, lease.signal);
  } catch {
    interrupted = true;
  }
  return { valid: valid && received === handle, calls, interrupted };
}

const next = () => new Promise((resolve) => setTimeout(resolve, 0));
const selectedFlags = [
  "streams_enable_constructors",
  "enable_request_signal",
  "writable_stream_spec_compliant_writer",
  "internal_writable_stream_abort_clears_queue",
  "assets_navigation_prefers_asset_serving",
  "nodejs_compat",
  "nodejs_compat_v2",
  "experimental",
];

async function probe(mode, original, env) {
  const state = {
    accepted: false,
    genericError: false,
    valid: true,
    fetched: 0,
    checks: 0,
    installs: 0,
    status: 0,
    length: null,
    encoding: null,
    type: null,
    bytes: 0,
    writes: 0,
    exact: true,
    eof: 0,
    streamAborts: 0,
    interrupted: false,
    locked: false,
    assetLocked: false,
  };
  const release = { ...original };
  if (mode === "short") release.size++;
  if (mode === "oversize") release.size--;
  if (mode === "wrong-digest") release.sha256 = "0".repeat(64);
  const lease = new AbortController();
  let helperSignal, response, stdin;
  const check = (value) => {
    state.valid &&= !!value;
    if (!value) throw Error("unexpected probe call");
  };
  const assets = {
    async fetch(request) {
      state.fetched++;
      check(state.checks === 1 && state.installs === 0 && state.fetched === 1);
      check(
        request.method === "GET" &&
          request.url === "https://assets.invalid/pateat-managed.crx" &&
          request.redirect === "manual" &&
          request.headers.get("accept-encoding") === "identity",
      );
      response = await env.ASSETS.fetch(request);
      state.status = response.status;
      state.length = response.headers.get("content-length");
      state.encoding = response.headers.get("content-encoding");
      state.type = response.headers.get("content-type");
      if (mode === "abort-asset") lease.abort();
      return response;
    },
  };
  const container = {
    async exec(argv, options) {
      const action = state.checks === 0 ? "check" : "install";
      const expected = [
        "pateat",
        action,
        release.version,
        release.id,
        release.sha256,
        String(release.size),
      ];
      helperSignal ??= options.signal;
      check(
        helperSignal === options.signal &&
          helperSignal instanceof AbortSignal &&
          !helperSignal.aborted,
      );
      check(
        fixedCall(argv, options, expected, {
          user: "10002:10002",
          cwd: "/",
          stdout: "ignore",
          stderr: "ignore",
          signal: helperSignal,
          ...(action === "install" ? { stdin: "pipe" } : {}),
        }),
      );
      const failure = mode === "role-" + action ? 2 : mode === "setpriv-" + action ? 127 : 0;
      if (failure) state.injectedExit = failure;
      if (action === "check") {
        state.checks++;
        check(!("stdin" in options) && state.fetched === 0);
        return {
          exitCode: Promise.resolve(
            failure || (mode === "hit" ? 0 : mode === "refuse-check" ? 1 : 3),
          ),
        };
      }
      state.installs++;
      check(
        (mode === "direct" || state.fetched === 1) &&
          state.installs === 1 &&
          options.stdin === "pipe",
      );
      const exit = Promise.withResolvers();
      const hash = new crypto.DigestStream("SHA-256");
      const writer = hash.getWriter();
      helperSignal.addEventListener("abort", () => exit.resolve(1), { once: true });
      stdin = new WritableStream({
        async write(chunk) {
          state.writes++;
          if (mode === "refuse-write") throw Error("private write failure");
          check(chunk instanceof Uint8Array);
          for (let i = 0; i < chunk.byteLength; ++i) {
            const offset = state.bytes + i;
            if (chunk[i] !== ((37 * offset + 11 * (offset >>> 8) + 123) & 255)) state.exact = false;
          }
          state.bytes += chunk.byteLength;
          await writer.write(chunk);
          if (mode === "abort-first" || (mode === "abort-final" && state.bytes === original.size)) {
            lease.abort();
            await next();
          }
        },
        async close() {
          state.eof++;
          await writer.close();
          const digest = Array.from(new Uint8Array(await hash.digest), (v) =>
            v.toString(16).padStart(2, "0"),
          ).join("");
          state.digestMatches = digest === release.sha256;
          exit.resolve(mode === "refuse-exit" || !state.digestMatches ? 1 : 0);
        },
        abort() {
          state.streamAborts++;
          exit.resolve(1);
        },
      });
      // A rejected launcher can exit before the first write is acknowledged.
      if (failure) exit.resolve(failure);
      return { stdin, exitCode: exit.promise };
    },
  };
  if (mode === "expired") lease.abort();
  try {
    await prepareManaged({
      assets: mode === "direct" ? env.ASSETS : assets,
      release,
      container,
      signal: lease.signal,
    });
    state.accepted = true;
  } catch (err) {
    state.genericError = err?.message === "Unavailable managed package";
  }
  const locked = () => stdin?.locked || response?.body?.locked;
  for (let i = 0; i < 10 && locked(); i++) {
    // oxlint-disable-next-line no-await-in-loop -- Check for stream cleanup after each event loop turn.
    await next();
  }
  state.interrupted = !!helperSignal?.aborted;
  state.locked = !!stdin?.locked;
  state.assetLocked = !!response?.body?.locked;
  if (mode === "direct") {
    for (const field of ["fetched", "status", "length", "encoding", "type", "assetLocked"])
      delete state[field];
  }
  return state;
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (request.method !== "POST" || !path.startsWith("/trial/"))
      return new Response(null, { status: 404, headers: { "x-probe": "blocked" } });
    const mode = path.slice("/trial/".length);
    if (mode === "supervisor") return Response.json(await supervisor());
    if (mode === "meta") {
      const flags = globalThis.Cloudflare.compatibilityFlags;
      return Response.json({
        effective: Object.fromEntries(selectedFlags.map((key) => [key, flags[key] ?? null])),
        resolvers: typeof Promise.withResolvers === "function",
        signal: request.signal instanceof AbortSignal,
      });
    }
    return Response.json(await probe(mode, await request.json(), env));
  },
};
