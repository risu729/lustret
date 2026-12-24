// The private Worker with a synthetic guest, and a caller for its binding.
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
      accepts: () => true,
      async start({ launch, lease, begin }) {
        await begin();
        const ended = Promise.withResolvers();
        lease.addEventListener("abort", ended.resolve, { once: true });
        return {
          ended: ended.promise,
          hold() {},
          async report() {},
          quiet: async () => [{ id: 1, title: "Synthetic" }],
          // Sends each wish back as if it were a frame.
          async view() {
            const { readable, writable } = new TransformStream();
            return { stdin: writable, stdout: readable, async end() {} };
          },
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
    if (request.headers.has("upgrade")) {
      const { pathname, search } = new URL(request.url);
      const [, name, ...path] = pathname.split("/");
      return env[name].fetch(`https://runtime.internal/${path.join("/")}${search}`, {
        headers: { Upgrade: "websocket" },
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
