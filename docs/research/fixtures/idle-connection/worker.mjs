import { DurableObject } from "cloudflare:workers";
import { startBrowser } from "./runtime/browser-run.mjs";

const minute = 60_000;

// The product controller runs unchanged. Only its container is a stand-in.
// With "loopback" stdin and stdout are one HTTP exchange with a real server.
function loopback(url) {
  return {
    async exec(_argv, { signal }) {
      const stdin = new IdentityTransformStream();
      const response = await fetch(url, { method: "POST", body: stdin.readable, signal });
      const [stdout, tail] = response.body.tee();
      // The guest ends its output only when its process has exited.
      const exitCode = tail.pipeTo(new WritableStream()).then(() => 0);
      return { stdin: stdin.writable, stdout, exitCode };
    },
  };
}

// With "memory" the guest lives in this isolate. No connection is open while
// it waits, so only the controller can hold the object.
function memory() {
  return {
    async exec() {
      const exit = Promise.withResolvers();
      let output;
      const stdout = new ReadableStream({
        start(controller) {
          output = controller;
          output.enqueue(new TextEncoder().encode("started\n"));
        },
      });
      const stdin = new WritableStream({
        write(chunk) {
          const line = new TextDecoder().decode(chunk);
          output.enqueue(new TextEncoder().encode(line.replace("close", "closed")));
          output.close();
          exit.resolve(0);
        },
      });
      return { stdin, stdout, exitCode: exit.promise };
    },
  };
}

export class Run extends DurableObject {
  instance = crypto.randomUUID();
  browser = null;

  async start(kind, url) {
    const watched = kind !== "none" && kind !== "pending";
    if (kind === "loopback" || kind === "memory") {
      this.browser = await startBrowser({
        container: kind === "loopback" ? loopback(url) : memory(),
        lease: new AbortController().signal,
        waitUntil: (work) => this.ctx.waitUntil(work),
      });
    }
    // The controls hold no browser.
    if (kind === "pending") this.ctx.waitUntil(new Promise(() => {}));
    await this.ctx.storage.put("started", this.instance);
    if (watched) await this.ctx.storage.setAlarm(Date.now() + minute);
  }

  // What the controller asks of its Durable Object while Chrome runs.
  async alarm() {
    this.browser?.hold();
    await this.ctx.storage.setAlarm(Date.now() + minute);
  }

  async stop() {
    const started = await this.ctx.storage.get("started");
    const result = {
      row: started !== undefined,
      sameInstance: started === this.instance,
      confirmed: false,
    };
    try {
      await this.browser.close();
      result.confirmed = true;
    } catch {
      // No handle or no confirmation. Either way nothing may be saved.
    }
    return result;
  }
}

export default {
  async fetch(request, env) {
    const { name, call, args } = await request.json();
    return Response.json((await env.RUN.getByName(name)[call](...args)) ?? null);
  },
};
