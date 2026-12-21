import { packageReceipt } from "../managed/receipt.mjs";

const path = "https://assets.invalid/pateat-managed.crx";
const program = "/opt/lustret/pateat";

function check(ok) {
  if (!ok) throw new Error("Unavailable managed package");
}

// Bound the bytes sent to exec even if there is no Content-Length. Only
// signal EOF after an exact transfer. The guest checks the pinned digest.
async function transfer(body, stdin, size, signal) {
  const sink = stdin.getWriter();
  let remaining = size;
  try {
    await body.pipeTo(
      new WritableStream({
        write(chunk) {
          signal.throwIfAborted();
          check(chunk instanceof Uint8Array && chunk.byteLength <= remaining);
          remaining -= chunk.byteLength;
          return sink.write(chunk);
        },
        close() {
          signal.throwIfAborted();
          check(remaining === 0);
          return sink.close();
        },
      }),
      { signal },
    );
  } catch {
    void sink.abort().catch(() => {});
    throw new Error("Failed managed package transfer");
  } finally {
    sink.releaseLock();
  }
}

// Call once under an exclusive launch lease before Chrome starts. The
// trusted controller supplies the build receipt and a signal covering both
// lease loss and the startup deadline. Never accept these inputs from a tool.
export async function prepareManaged({ assets, container, release, signal }) {
  const lifetime = new AbortController();
  const aborted = Promise.withResolvers();
  const interrupt = () => {
    lifetime.abort();
    aborted.reject(new Error("Interrupted launch"));
  };
  let body;
  function discardBody() {
    if (body && !body.locked) void body.cancel().catch(() => {});
  }

  async function prepare() {
    const { version, id, sha256, size } = packageReceipt(release);
    const args = [version, id, sha256, String(size)];
    function exec(mode) {
      lifetime.signal.throwIfAborted();
      return container.exec([program, mode, ...args], {
        user: "10002:10002",
        signal: lifetime.signal,
        stdout: "ignore",
        stderr: "ignore",
        ...(mode === "install" ? { stdin: "pipe" } : {}),
      });
    }

    const probe = await exec("check");
    const status = await probe.exitCode;
    if (status === 0) return;
    check(status === 3);
    lifetime.signal.throwIfAborted();
    const response = await assets.fetch(
      new Request(path, {
        redirect: "manual",
        signal: lifetime.signal,
        headers: { "Accept-Encoding": "identity" },
      }),
    );
    body = response.body;
    // An asset binding can return a response after our caller has left.
    if (lifetime.signal.aborted) {
      discardBody();
      lifetime.signal.throwIfAborted();
    }
    const length = response.headers.get("content-length");
    check(
      body &&
        response.status === 200 &&
        !response.redirected &&
        !response.headers.has("content-range") &&
        (response.headers.get("content-encoding") ?? "identity") === "identity" &&
        (length === null || length === String(size)),
    );

    const installation = await exec("install");
    const success = installation.exitCode.then((code) => check(code === 0));
    await Promise.all([success, transfer(body, installation.stdin, size, lifetime.signal)]);
  }

  try {
    signal.throwIfAborted();
    signal.addEventListener("abort", interrupt, { once: true });
    await Promise.race([aborted.promise, prepare()]);
    signal.throwIfAborted();
  } catch {
    lifetime.abort();
    throw new Error("Unavailable managed package");
  } finally {
    signal?.removeEventListener("abort", interrupt);
    discardBody();
  }
}
