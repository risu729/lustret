// The private Worker with a synthetic guest, and a caller for its binding.
import { keepScreen } from "./screen.mjs";
import * as worker from "./worker.mjs";

export { Runtime } from "./worker.mjs";

export class Browsers extends worker.Browsers {
  reset() {
    this.ctx.abort("synthetic reset");
  }
}

export class Task extends worker.Task {
  due() {
    return this.ctx.storage.getAlarm();
  }
  async wake() {
    await this.alarm();
    return null;
  }
  guest() {
    return {
      async start({ launch, lease, begin, changed }) {
        await begin();
        const ended = Promise.withResolvers();
        lease.addEventListener("abort", ended.resolve, { once: true });
        // Its screen names each request and repeats what the page sends.
        const screen = keepScreen({
          changed,
          open: async () => ({
            async ask(path, { act, method, headers, body } = {}) {
              if (method)
                return new Response(
                  `${method} ${path} ${headers["x-upload-path"]} ${await new Response(body).text()}`,
                );
              if (!headers) return new Response(`Screen ${path}`);
              if (path !== "/socket") return new Response(null, { status: 400 });
              const { 0: client, 1: server } = new WebSocketPair();
              server.accept();
              server.addEventListener("message", ({ data }) => server.send(`${act} ${data}`));
              return new Response(null, { status: 101, webSocket: client });
            },
            tell() {},
            async end() {},
            closing: new AbortController().signal,
            ended: new Promise(() => {}),
          }),
          waitUntil: (work) => this.ctx.waitUntil(work),
        });
        screen.ready();
        return {
          ended: ended.promise,
          screen,
          hold() {},
          async report() {},
          quiet: async () => [{ id: 1, title: "Synthetic" }],
          async run({ script }) {
            return {
              failed: false,
              personNeeded: script === "ask",
              ...(script === "ask" ? { message: "Solve it" } : {}),
              text: `${launch.kind} ${script}`,
              truncated: false,
              screenshots: [],
              tabs: [{ id: 1, title: "Synthetic" }],
            };
          },
          async close() {
            ended.resolve();
          },
        };
      },
      snapshot: async () => "synthetic",
      async stop() {},
    };
  }
}

export default {
  async fetch(request, env, { exports }) {
    const { pathname, search } = new URL(request.url);
    if (pathname !== "/") {
      const [, name, ...path] = pathname.split("/");
      const { method, body } = request;
      const sent = ["upgrade", "x-upload-path"].filter((header) => request.headers.has(header));
      return env[name].fetch(`https://runtime.internal/${path.join("/")}${search}`, {
        method,
        headers: Object.fromEntries(sent.map((header) => [header, request.headers.get(header)])),
        body,
      });
    }
    const [binding, name, args] = await request.json();
    const { Browsers: shared, Task: tasks } = exports;
    if (binding === "due") return Response.json(await tasks.getByName(name).due());
    if (binding === "alarm") return Response.json(await tasks.getByName(name).wake());
    if (binding === "reset")
      return Response.json(
        await shared
          .getByName("owner")
          .reset()
          .catch(() => null),
      );
    try {
      return Response.json(await env[binding].call(name, args));
    } catch (error) {
      return new Response(error.message, { status: 500 });
    }
  },
};
