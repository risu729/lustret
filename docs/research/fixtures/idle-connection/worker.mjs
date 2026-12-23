import { DurableObject } from "cloudflare:workers";
import { startBrowser } from "./runtime/browser-run.mjs";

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

// With "memory" the guest lives in this isolate. No runtime I/O is pending
// while it waits, so nothing but waitUntil can hold the object.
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

  async start(url, guest, mode) {
    const lease = new AbortController();
    this.browser = await startBrowser({
      container: guest === "loopback" ? loopback(url) : memory(),
      lease: lease.signal,
      waitUntil: mode === "waitUntil" ? (work) => this.ctx.waitUntil(work) : () => {},
    });
    await this.ctx.storage.put("started", this.instance);
  }

  async alarmIn(milliseconds) {
    await this.ctx.storage.setAlarm(Date.now() + milliseconds);
  }

  async stop() {
    const result = {
      row: (await this.ctx.storage.get("started")) !== undefined,
      sameInstance: (await this.ctx.storage.get("started")) === this.instance,
      connected: this.browser !== null,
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

  async alarm() {
    await this.ctx.storage.put("alarm", await this.stop());
  }

  async result() {
    return (await this.ctx.storage.get("alarm")) ?? null;
  }
}

export default {
  async fetch(request, env) {
    const { name, call, args } = await request.json();
    return Response.json((await env.RUN.getByName(name)[call](...args)) ?? null);
  },
};
