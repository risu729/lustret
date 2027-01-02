import { logger } from "../mcp/log.ts";
import type { Runtime } from "../mcp/server.ts";
import type { Arguments, Tool } from "../mcp/tools.ts";
import { ask, pass } from "./caller.ts";
import type { Env } from "./env.ts";
import { networksOf, standard } from "./networks.ts";
import { exportsOf, home, type OwnTool, sharedOf } from "./objects.ts";
import { transfer } from "./transfers.ts";

// What the owner asks of the tasks. Whoever calls it has checked the login, or that a
// link to a file has the form of one.
export const runtimeOf = (env: Env, ctx: object): Runtime => {
  const exports = exportsOf(ctx);
  const { Browsers: shared, Task: tasks } = exports;
  async function open(args: Arguments<"open_session">) {
    const known = sharedOf(shared);
    const networks = networksOf(env);
    const { newProfile, network: chosen = null } = args;
    let { profile = null } = args;
    let network = chosen ?? standard;
    if (!networks.includes(network)) return { refused: "unknown_network" };
    if (newProfile !== undefined) {
      if (profile !== null) return { refused: "two_profiles" };
      profile = crypto.randomUUID();
      await ask(env, known, "create", profile, newProfile, network);
    } else if (profile !== null) {
      const last = await ask(env, known, "open", profile, chosen);
      if (last === null) return { refused: "unknown_profile" };
      network = last;
      // Another exit than the usual one could cost the logins, so never replace it.
      if (!networks.includes(network)) return { refused: "unknown_network" };
    }
    // The first use of a task decides where it runs, and its browser starts nearby
    // if it can. Without a hint that is where the agent's own servers are, far from
    // the sites.
    const task = tasks.getByName(crypto.randomUUID(), { locationHint: home });
    const opened = await ask(env, task, "open", profile, network);
    return { ...opened, network, ...(profile !== null && { profile }) };
  }
  async function answer(name: Tool, args: Arguments) {
    if (name === "open_session") return await open(args as Arguments<"open_session">);
    if (name === "list_profiles") {
      const listed = await ask(env, sharedOf(shared), "list");
      return { networks: networksOf(env), ...listed };
    }
    // Every other tool is about one task.
    const { task, ...rest } = args as Arguments<OwnTool>;
    return await ask(env, tasks.getByName(task), "call", name, rest);
  }
  return {
    async call(name, args) {
      const startedAt = Date.now();
      const log = logger({ tool: name, ...("task" in args && { task: args.task }) });
      try {
        const reply = await answer(name, args);
        const { refused, task } = reply as { refused?: string; task?: string };
        log("tool called", {
          ms: Date.now() - startedAt,
          ...(refused && { refused }),
          ...(name === "open_session" && !refused && { task }),
        });
        return reply;
      } catch (error) {
        log("tool failed", { ms: Date.now() - startedAt, error });
        throw error;
      }
    },
    file: (request) =>
      transfer(request, {
        bucket: env.FILES,
        find: (link) => ask(env, sharedOf(exports.Transfers), "find", link),
      }),
    tasks: (request) => pass(env, sharedOf(exports.Browsers), request),
    task: (task, request) => pass(env, exports.Task.getByName(task), request),
  };
};
