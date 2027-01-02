import { WorkerEntrypoint } from "cloudflare:workers";
import { logger } from "../mcp/log.mjs";
import { createApp } from "../mcp/server.mjs";
import { ownerBrowsers } from "./browsers.mjs";
import {
  ask,
  checkCaller,
  header,
  makeGuest,
  operations,
  OwnObject,
  pass,
  respond,
} from "./caller.mjs";
import { containerGuest, lendProfile, stopContainer } from "./container.mjs";
import { taskFiles } from "./files.mjs";
import { guestFiles } from "./guest-files.mjs";
import { prepareManaged } from "./managed-package.mjs";
import { loanLimit } from "./move.mjs";
import { connectSite } from "./network.mjs";
import { networksOf, routeOf, standard } from "./networks.mjs";
import { answerService, isService } from "./service.mjs";
import { session } from "./session.mjs";
import { transfer, transferLinks } from "./transfers.mjs";
import { answerVault, vaultLaunches } from "./vault.mjs";

const authorization = "owner-v1";
const owner = "owner";
const prefixOf = (task) => `tasks/${task}/`;
// Two CPUs, because Chrome draws without a GPU and half a CPU made pages slow. Memory
// costs whatever a Container has, used or not. Its disk is as large as before, because
// a copy from a larger one might not start. See the load and cost checks in
// docs/research/lustret.md.
const instance = { vcpu: 2, memoryMib: 4096, diskMb: 16_000 };
// The object that lends an old profile once. No task has such a name.
const lending = "lend/";
// The connection of the owner's page of one task and Selkies' page there, with the
// hand of a page that acts, and how long the first may stay open without a browser.
const uuid = "[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}";
const takeoverPath = new RegExp(`^/task/(${uuid})/(live|look|act)(?:/(${uuid}))?(/.*)?$`, "u");
const lookLimit = 10 * 60_000;
// Near the owner and most of the owner's sites.
const home = "apac-ne";
// The one object of a class that all tasks share. The hint counts only when an
// object is first used, so a move takes a new name and leaves the data behind.
const sharedOf = (objects) => objects.getByName(home, { locationHint: home });
// The connection of each page of the owner to the list of tasks.
const listPath = "/live";

// The page can have gone already.
function send(socket, text) {
  try {
    socket.send(text);
  } catch {
    end(socket);
  }
}
function end(socket, reason) {
  try {
    socket.close(1000, reason);
  } catch {
    // The other side was faster.
  }
}

// Recludat and Pateat's service answer only this Worker, by the token in each call.
// See their documentation of `Browser` and `ManagedBrowser`.
function vaultOf({ VAULT: vault, VAULT_TOKEN: tokens }) {
  const operation =
    (name) =>
    async (...args) => {
      // The call travels right behind the token, which saves a round trip. Recludat
      // runs it only once it has accepted the token.
      using granted = vault.open(await tokens.getToken());
      // A refusal fails the call. Do not report it once more as unhandled.
      granted.catch(() => {});
      return await granted[name](...args);
    };
  return { session: operation("session"), request: operation("request"), end: operation("end") };
}
const serviceOf = ({ SERVICE: service, SERVICE_TOKEN: tokens }) => ({
  async fetch(url, init) {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${await tokens.getToken()}`);
    return await service.fetch(url, { ...init, headers });
  },
});

// One object lends the browsers and named profiles of the owner.
export class Browsers extends OwnObject {
  #browsers = ownerBrowsers(this.ctx.storage);
  constructor(ctx, env) {
    super(ctx, env);
    // A page asks whether its connection still works. This wakes nothing.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  [operations] = {
    take: (...args) => {
      const taken = this.#browsers.take(...args);
      this.#push();
      return taken;
    },
    use: (run) => {
      this.#browsers.use(run);
      this.#push();
    },
    release: (run, state) => {
      this.#browsers.release(run, state);
      this.#push();
    },
    create: (...args) => {
      this.#browsers.create(...args);
      this.#push();
    },
    open: (...args) => this.#browsers.open(...args),
    tell: (task, state) => {
      this.#browsers.tell(task, state);
      this.#push();
    },
    list: () => this.#browsers.list(),
  };

  // The runtime can forget this object while its pages stay connected.
  #pushed = null;
  #push() {
    const text = JSON.stringify(this.#browsers.overview());
    if (text === this.#pushed) return;
    this.#pushed = text;
    for (const socket of this.ctx.getWebSockets()) send(socket, text);
  }
  // A page that lists the tasks. Its login ends at until. Without a WebSocket it
  // gets the list once.
  async [respond](request) {
    if (!request.headers.has("upgrade")) return Response.json(this.#browsers.overview());
    const until = Number(new URL(request.url).searchParams.get("until"));
    const { 0: client, 1: socket } = new WebSocketPair();
    this.ctx.acceptWebSocket(socket);
    socket.serializeAttachment(until);
    send(socket, JSON.stringify(this.#browsers.overview()));
    const next = await this.ctx.storage.getAlarm();
    if (next === null || next > until) await this.ctx.storage.setAlarm(until);
    return new Response(null, { status: 101, webSocket: client });
  }
  // What the page of all tasks asks for: to stop the browser of one of them, or
  // the statistics for its own time zone.
  async webSocketMessage(socket, text) {
    if (typeof text !== "string" || socket.deserializeAttachment() <= Date.now()) return;
    const { stop, statistics } = JSON.parse(text);
    if (this.#browsers.overview().tasks.some(({ task, running }) => running && task === stop))
      await ask(this.env, this.ctx.exports.Task.getByName(stop), "stop");
    if (Number.isInteger(statistics) && Math.abs(statistics) < 24 * 60)
      send(socket, JSON.stringify({ statistics: this.#browsers.statistics(statistics) }));
  }
  webSocketClose(socket) {
    end(socket);
  }
  async alarm() {
    const now = Date.now();
    const open = [];
    for (const socket of this.ctx.getWebSockets()) {
      const until = socket.deserializeAttachment();
      if (until > now) open.push(until);
      else end(socket, "login");
    }
    if (open.length) await this.ctx.storage.setAlarm(Math.min(...open));
  }
}

// One object keeps the links to files of every task.
export class Transfers extends OwnObject {
  #links = transferLinks(this.ctx.storage);

  [operations] = {
    issue: (file) => this.#links.issue(file),
    find: (link) => this.#links.find(link),
  };
  alarm() {
    this.#links.expire();
  }
}

// One object per task, on its own Container. After an image update another object
// of this class starts the old copy and lends the profile in it. It has no task.
export class Task extends OwnObject {
  #log = logger({ task: this.ctx.id.name });
  #files = taskFiles({
    sql: this.ctx.storage.sql,
    bucket: this.env.FILES,
    prefix: prefixOf(this.ctx.id.name),
    issue: async (file) => {
      if (!this.env.FILES_HOST) throw new Error("FILES_HOST is not set");
      const { link, expires } = await ask(
        this.env,
        sharedOf(this.ctx.exports.Transfers),
        "issue",
        file,
      );
      return {
        url: `https://${this.env.FILES_HOST}/${link}`,
        expires: new Date(expires).toISOString(),
      };
    },
  });
  #session = session({
    files: this.#files,
    storage: this.ctx.storage,
    guest: this[makeGuest](),
    // A stub that has failed once never works again, so use each for one call.
    browsers: {
      take: (...args) => this.#shared("take", ...args),
      release: (...args) => this.#shared("release", ...args),
      use: (...args) => this.#shared("use", ...args),
      usage: (task) => ask(this.env, this.ctx.exports.Task.getByName(task), "usage"),
      giveWay: (task) => ask(this.env, this.ctx.exports.Task.getByName(task), "giveWay"),
      tell: (...args) => this.#shared("tell", ...args),
    },
    // Storage holds back every reply until this write is safe.
    setAlarm: (at) => this.ctx.waitUntil(this.ctx.storage.setAlarm(at)),
    waitUntil: (work) => this.ctx.waitUntil(work),
    log: this.#log,
  });

  // PATEAT is the verified receipt of the release in ASSETS. Only tests leave it out.
  #vault =
    this.env.PATEAT &&
    vaultLaunches(vaultOf(this.env), (body) => this.#session.answerPateat(body), {
      log: this.#log,
    });

  // Names the Container that runs, for the entry points that it alone may use.
  #key = null;

  #shared(name, ...args) {
    return ask(this.env, sharedOf(this.ctx.exports.Browsers), name, ...args);
  }
  [makeGuest]() {
    const { container, exports, id } = this.ctx;
    const { ASSETS: assets, PATEAT: release } = this.env;
    const task = id.name;
    const guest = containerGuest({
      container,
      image: container.images.browser,
      instance,
      lender: () => {
        const other = exports.Task.getByName(lending + crypto.randomUUID());
        return {
          lend: (snapshot) => ask(this.env, other, "lend", snapshot),
          loanSize: () => ask(this.env, other, "loanSize"),
          loanPart: (part) => ask(this.env, other, "loanPart", part),
          checkLoan: () => ask(this.env, other, "checkLoan"),
          endLoan: () => ask(this.env, other, "endLoan"),
        };
      },
      connect: async ({ container: started }) => {
        const { Files, Network } = exports;
        this.#key = crypto.randomUUID();
        const props = { task, key: this.#key };
        const network = this.ctx.storage.kv.get("network") ?? standard;
        const site = Network({ props: { ...props, network } });
        await Promise.all([
          started.interceptOutboundHttp("network.lustret.internal", site),
          started.interceptOutboundHttp("files.lustret.internal", Files({ props })),
        ]);
      },
      install: async ({ container: started, signal }) => {
        if (!release) return;
        const { Pateat } = exports;
        const [launch] = await Promise.all([
          this.#vault.open(),
          prepareManaged({ assets, container, release, signal }),
        ]);
        // A later start could own the container by now.
        signal.throwIfAborted();
        await started.interceptOutboundHttp("pateat.invalid", Pateat({ props: { task, launch } }));
      },
      files: this.#files,
      log: this.#log,
    });
    return {
      ...guest,
      stop: () => {
        this.#key = null;
        this.#vault?.close();
        return guest.stop();
      },
    };
  }
  [operations] = {
    open: (profile, network) => {
      const opened = this.#session.open({ owner, task: this.ctx.id.name, authorization, profile });
      // Each browser of this task uses it, whatever a later task chooses.
      this.ctx.storage.kv.put("network", network);
      this.#session.startEarly();
      return opened;
    },
    call: (name, args) => this.#session.call(name, args),
    usage: () => this.#session.usage(),
    giveWay: () => this.#session.giveWay(),
    stop: () => this.#session.stop(),
    lend: (snapshot) => this.#lend(snapshot),
    loanSize: () => this.#loan.size(),
    loanPart: (part) => this.#loan.part(part),
    checkLoan: () => this.#loan.check(),
    endLoan: () => this.#endLoan(),
    runs: (key) => this.#key !== null && this.#key === key,
    allow: (bytes) => this.#files.allow(bytes),
    fits: (bytes) => this.#files.fits(bytes),
    askVault: (launch, body) => this.#vault?.ask(launch, body) ?? null,
    isCurrent: (launch) => this.#vault?.current(launch) ?? false,
  };
  // A WebSocket of the owner's page, until the login ends that opened it, or
  // what the page asks of Selkies.
  async [respond](request) {
    const url = new URL(request.url);
    const until = Number(url.searchParams.get("until"));
    const [, , kind, hand = null, path] = takeoverPath.exec(url.pathname);
    if (kind !== "live") {
      const upgrade = request.headers.has("upgrade");
      const { method, headers, body } = request;
      const query = url.searchParams.get("path");
      const target = query === null ? path : `${path}?${new URLSearchParams({ path: query })}`;
      const sent = { method, headers: Object.fromEntries(headers), body };
      const answer = await this.#session.desk(target, { hand, upgrade, until, sent });
      return answer ?? new Response(null, { status: 404 });
    }
    const { 0: client, 1: socket } = new WebSocketPair();
    socket.accept();
    let open = true;
    let page;
    let expiry;
    let look;
    // Also when this side closes. The other one may ignore that.
    const left = () => {
      open = false;
      clearTimeout(expiry);
      clearInterval(look);
      page?.left();
    };
    const close = (reason) => {
      if (!open) return;
      open = false;
      try {
        socket.close(1000, reason);
      } catch {
        // The other side was faster.
      }
      left();
    };
    const connection = {
      close,
      send(text) {
        try {
          socket.send(text);
        } catch {
          close("lost");
        }
      },
    };
    page = this.#session.connect(connection, hand);
    // A timer cannot wait longer than about 24 days.
    expiry = setTimeout(close, Math.min(until - Date.now(), 2 ** 31 - 1), "login");
    look = setInterval(() => page.needed() || close("idle"), lookLimit);
    socket.addEventListener("close", left);
    socket.addEventListener("error", left);
    socket.addEventListener("message", ({ data }) => {
      if (open && typeof data === "string") page.hear(data);
    });
    return new Response(null, { status: 101, webSocket: client });
  }
  alarm() {
    if (!this.ctx.id.name.startsWith(lending)) return this.#session.alarm();
    // Come back if the Container does not stop. Its end deletes this alarm.
    this.ctx.waitUntil(this.ctx.storage.setAlarm(Date.now() + 60_000));
    return this.#endLoan();
  }
  #loan;
  #loanEnded = false;
  // Start the old copy and begin to make an archive of its profile. The alarm stops the
  // Container if the task that asked is lost.
  #lend(snapshot) {
    if (this.#loanEnded) throw new Error("Ended loan");
    this.ctx.waitUntil(this.ctx.storage.setAlarm(Date.now() + loanLimit));
    this.#loan = lendProfile(this.ctx.container, instance);
    return this.#loan.open(snapshot);
  }
  async #endLoan() {
    this.#loanEnded = true;
    await stopContainer(this.ctx.container);
    await this.ctx.storage.deleteAll();
  }
}

// Where managed Pateat asks for the owner's vault and for its own service. The
// props name the launch, so nothing in the guest can.
export class Pateat extends WorkerEntrypoint {
  fetch(request) {
    const { task, launch } = this.ctx.props;
    const { PATEAT: release } = this.env;
    const log = logger({ task });
    const owned = (name, ...args) =>
      ask(this.env, this.ctx.exports.Task.getByName(task), name, ...args);
    if (isService(request))
      return answerService(request, {
        extension: release.id,
        current: () => owned("isCurrent", launch),
        service: serviceOf(this.env),
        log,
      });
    return answerVault(request, {
      extension: release.id,
      ask: (body) => owned("askVault", launch, body),
      log,
    });
  }
}

// An entry point for the Container that runs for a task. Another Worker could bind
// to it and choose the props, but does not know the key.
class ContainerEntrypoint extends WorkerEntrypoint {
  async fetch(request) {
    const { task, key } = this.ctx.props;
    const known = typeof task === "string" && typeof key === "string";
    if (!known || !(await ask(this.env, this.ctx.exports.Task.getByName(task), "runs", key)))
      return new Response(null, { status: 403 });
    return this[respond](request);
  }
}

// Where each Container gets and keeps the files of its task.
export class Files extends ContainerEntrypoint {
  [respond](request) {
    const { task } = this.ctx.props;
    const askTask = (name, bytes) =>
      ask(this.env, this.ctx.exports.Task.getByName(task), name, bytes);
    const answer = guestFiles({
      bucket: this.env.FILES,
      prefix: prefixOf(task),
      allow: (bytes) => askTask("allow", bytes),
      fits: (bytes) => askTask("fits", bytes),
      log: logger({ task }),
    });
    return answer(request);
  }
}

// Where the proxy in each Container asks for a connection to a site.
export class Network extends ContainerEntrypoint {
  [respond](request) {
    const { task, network } = this.ctx.props;
    return connectSite(request, {
      route: routeOf(this.env, network),
      waitUntil: (work) => this.ctx.waitUntil(work),
      log: logger({ task }),
    });
  }
}

// What the owner asks of the tasks. Whoever calls it has checked the login, or that a
// link to a file has the form of one.
const runtimeOf = (env, { exports }) => {
  async function answer(name, args) {
    const { Browsers: shared, Task: tasks } = exports;
    if (name === "open_session") {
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
        network = await ask(env, known, "open", profile, chosen);
        if (network === null) return { refused: "unknown_profile" };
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
    if (name === "list_profiles") {
      const listed = await ask(env, sharedOf(shared), "list");
      return { networks: networksOf(env), ...listed };
    }
    const { task, ...rest } = args;
    return ask(env, tasks.getByName(task), "call", name, rest);
  }
  return {
    async call(name, args) {
      const startedAt = Date.now();
      const log = logger({ tool: name, ...(args.task && { task: args.task }) });
      try {
        const reply = await answer(name, args);
        const { refused } = reply;
        log("tool called", {
          ms: Date.now() - startedAt,
          ...(refused && { refused }),
          ...(name === "open_session" && !refused && { task: reply.task }),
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

// The RUNTIME binding of the earlier public Worker, which has checked the owner. Both
// hosts lead to that one until the infrastructure repository moves them. Its token
// says who it is, and its binding carries these values.
const consumer = "lustret-mcp";
export class Runtime extends WorkerEntrypoint {
  async #check(token) {
    const { props } = this.ctx;
    if (props.consumer !== consumer || props.scope !== authorization)
      throw new Error("Unknown consumer");
    await checkCaller(this.env, token);
  }
  async call(name, args, token) {
    await this.#check(token);
    return await runtimeOf(this.env, this.ctx).call(name, args);
  }
  async fetch(request) {
    await this.#check(request.headers.get(header));
    const runtime = runtimeOf(this.env, this.ctx);
    const { pathname } = new URL(request.url);
    if (pathname === listPath) return await runtime.tasks(request);
    const [, task] = takeoverPath.exec(pathname) ?? [];
    return await (task ? runtime.task(task, request) : runtime.file(request));
  }
}

export default createApp(({ env, executionCtx }) => runtimeOf(env, executionCtx));
