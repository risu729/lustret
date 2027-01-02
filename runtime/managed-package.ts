import { type Executor, openInstaller } from "./guest.ts";
import { packageReceipt, type UncheckedReceipt } from "../managed/receipt.ts";

const path = "https://assets.invalid/pateat-managed.crx";

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Unavailable managed package");
}

// Bound the bytes sent to exec even if there is no Content-Length. Only
// signal EOF after an exact transfer. The guest checks the pinned digest.
async function transfer(
  body: ReadableStream<Uint8Array>,
  stdin: WritableStream<Uint8Array>,
  size: number,
  signal: AbortSignal,
) {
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
  } catch (error) {
    void sink.abort().catch(() => {});
    throw new Error("Failed managed package transfer", { cause: error });
  } finally {
    sink.releaseLock();
  }
}

interface Options {
  assets: { fetch(request: Request): Promise<Response> };
  container: Executor;
  release: UncheckedReceipt;
  signal: AbortSignal;
}
// Call once under an exclusive launch lease before Chrome starts. The
// trusted controller supplies the build receipt and a signal covering both
// lease loss and the startup deadline. Never accept these inputs from a tool.
export async function prepareManaged({ assets, container, release, signal }: Options) {
  const lifetime = new AbortController();
  const aborted = Promise.withResolvers<never>();
  const interrupt = () => {
    lifetime.abort();
    aborted.reject(new Error("Interrupted launch"));
  };
  let body: Response["body"] = null;
  function discardBody() {
    if (body && !body.locked) void body.cancel().catch(() => {});
  }

  async function prepare() {
    const { version, id, sha256, size } = packageReceipt(release);
    const args = [version, id, sha256, String(size)];
    const exec = (mode: "check" | "install") =>
      openInstaller(container, mode, args, lifetime.signal);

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
    check(installation.stdin);
    const success = installation.exitCode.then((code) => check(code === 0));
    await Promise.all([success, transfer(body, installation.stdin, size, lifetime.signal)]);
  }

  try {
    signal.throwIfAborted();
    signal.addEventListener("abort", interrupt, { once: true });
    await Promise.race([aborted.promise, prepare()]);
    signal.throwIfAborted();
  } catch (error) {
    lifetime.abort();
    throw new Error("Unavailable managed package", { cause: error });
  } finally {
    signal?.removeEventListener("abort", interrupt);
    discardBody();
  }
}
