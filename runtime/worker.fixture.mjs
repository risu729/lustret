// The private Worker with a synthetic guest, and a caller for its binding.
import * as worker from "./worker.mjs";

export { Browsers, Runtime } from "./worker.mjs";

export class Task extends worker.Task {
  due() {
    return this.ctx.storage.getAlarm();
  }
  guest() {
    return {
      accepts: () => true,
      async start({ launch, lease }) {
        const ended = Promise.withResolvers();
        lease.addEventListener("abort", ended.resolve, { once: true });
        return {
          ended: ended.promise,
          hold() {},
          async run({ script }) {
            return {
              failed: false,
              personNeeded: false,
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
    const [binding, name, args] = await request.json();
    if (binding === "due") return Response.json(await exports.Task.getByName(name).due());
    try {
      return Response.json(await env[binding].call(name, args));
    } catch (error) {
      return new Response(error.message, { status: 500 });
    }
  },
};
