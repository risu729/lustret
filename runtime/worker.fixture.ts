// The Worker with a synthetic guest, and a caller for its binding.
import { keepScreen } from "./screen.ts";
import { ask, header, makeGuest } from "./caller.ts";
import * as worker from "./worker.ts";

export { Files, Network, Runtime, Transfers } from "./worker.ts";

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
  // Only what a task asks of its guest.
  override [makeGuest](): any {
    const { ctx } = this;
    return {
      async start({ launch, lease, begin, changed }) {
        await begin();
        const ended = Promise.withResolvers<void>();
        lease.addEventListener("abort", ended.resolve, { once: true });
        // Its screen names each request and repeats what the page sends.
        const screen = keepScreen({
          changed,
          open: async () => ({
            async ask(path, { act, method, headers, body }: Record<string, any> = {}) {
              if (headers && header in headers) throw new Error("The token reached the guest");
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
          waitUntil: (work) => ctx.waitUntil(work),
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
    // What the earlier public Worker adds, unless a test leaves it out or makes its own.
    const token = async () => {
      const given = request.headers.get(header);
      return given === "none" ? null : (given ?? (await env.TOKEN.getToken()));
    };
    if (pathname !== "/") {
      const [, name, ...path] = pathname.split("/");
      const { method, body } = request;
      const sent = ["upgrade", "x-upload-path"].filter((one) => request.headers.has(one));
      const passed = sent.map((one) => [one, request.headers.get(one)]);
      const added = await token();
      if (added) passed.push([header, added]);
      return env[name].fetch(`https://runtime.internal/${path.join("/")}${search}`, {
        method,
        headers: Object.fromEntries(passed),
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
          .getByName("apac-ne")
          .reset()
          .catch(() => null),
      );
    // The entry points of a Container, with props that another Worker could choose.
    if (binding === "container") return exports[name]({ props: args }).fetch("http://files/out/a");
    try {
      // Another Worker can bind to a class of objects and guess the name of one.
      if (binding === "object") {
        const [kind, called, ...rest] = name as [string, string, string, ...unknown[]];
        const object = exports[kind].getByName(called);
        if (args === "own") return Response.json(await ask(env, object, ...(rest as [never])));
        if (args === "method") return Response.json(await object[rest[0]](...rest.slice(1)));
        if (args === "fetch") return await object.fetch("https://runtime.internal/live?until=0");
        return Response.json(await object.ask(args, ...rest));
      }
      return Response.json(await env[binding].call(name, args, (await token()) ?? undefined));
    } catch (error) {
      return new Response(error.message, { status: 500 });
    }
  },
};
