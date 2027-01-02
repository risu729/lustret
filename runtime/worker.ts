import { WorkerEntrypoint } from "cloudflare:workers";
import { logger } from "../mcp/log.ts";
import { createApp, type Runtime as PublicRuntime } from "../mcp/server.ts";
import type { Arguments, Tool } from "../mcp/tools.ts";
import { ownerBrowsers, type Released, type Seen } from "./browsers.ts";
import {
  ask,
  checkCaller,
  type Handle,
  header,
  makeGuest,
  operations,
  OwnObject,
  pass,
  respond,
} from "./caller.ts";
import { containerGuest, type Guest, lendProfile, stopContainer } from "./container.ts";
import type { Env } from "./env.ts";
import { taskFiles } from "./files.ts";
import type { Part } from "./guest.ts";
import { guestFiles } from "./guest-files.ts";
import { prepareManaged } from "./managed-package.ts";
import { type Lender, loanLimit } from "./move.ts";
import { connectSite } from "./network.ts";
import { networksOf, routeOf, standard } from "./networks.ts";
import { answerService, isService, type Service } from "./service.ts";
import { session, type Usage } from "./session.ts";
import { type Granted, transfer, transferLinks } from "./transfers.ts";
import { answerVault, type Vault, vaultLaunches } from "./vault.ts";

// What a task answers to other objects, and to the entry points below.
interface TaskOperations extends Lender {
  open(profile: string | null, network: string): { task: string; next: string | null };
  call(name: OwnTool, args: Omit<Arguments, "task">): Promise<unknown>;
  usage(): Usage;
  giveWay(): Promise<void>;
  stop(): void;
  runs(key: string): boolean;
  allow(bytes: number): boolean;
  fits(bytes: number): boolean;
  askVault(launch: string, body: unknown): Promise<unknown>;
  isCurrent(launch: string): boolean;
}
type OwnTool = Exclude<Tool, "open_session" | "list_profiles">;
// The entry points that only a running Container gets, with what names it.
interface ContainerProps {
  task: string;
  key: string;
}
interface NetworkProps extends ContainerProps {
  network: string;
}
interface PateatProps {
  task: string;
  launch: string;
}
type Entry<Props> = (options: { props: Props }) => Fetcher;
interface Exports {
  Browsers: Objects<Browsers[typeof operations]>;
  Transfers: Objects<Transfers[typeof operations]>;
  Task: Objects<TaskOperations>;
  Files: Entry<ContainerProps>;
  Network: Entry<NetworkProps>;
  Pateat: Entry<PateatProps>;
}
// Cloudflare makes these from the exports of this file.
const exportsOf = (ctx: object) => (ctx as { exports: Exports }).exports;

const authorization = "owner-v1";
const owner = "owner";
const prefixOf = (task: string) => `tasks/${task}/`;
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
interface Objects<Own> {
  getByName(name: string, options?: { locationHint: DurableObjectLocationHint }): Handle<Own>;
}
// The one object of a class that all tasks share. The hint counts only when an
// object is first used, so a move takes a new name and leaves the data behind.
const sharedOf = <Own>(objects: Objects<Own>) => objects.getByName(home, { locationHint: home });
// The connection of each page of the owner to the list of tasks.
const listPath = "/live";

// The page can have gone already.
function send(socket: WebSocket, text: string) {
  try {
    socket.send(text);
  } catch {
    end(socket);
  }
}
function end(socket: WebSocket, reason?: string) {
  try {
    socket.close(1000, reason);
  } catch {
    // The other side was faster.
  }
}

// Recludat and Pateat's service answer only this Worker, by the token in each call.
// See their documentation of `Browser` and `ManagedBrowser`.
function vaultOf({ VAULT: vault, VAULT_TOKEN: tokens }: Env): Vault {
  async function granted<Value>(action: (opened: Vault) => Promise<Value>) {
    // The call travels right behind the token, which saves a round trip. Recludat
    // runs it only once it has accepted the token.
    using opened = vault.open(await tokens.getToken());
    // A refusal fails the call. Do not report it once more as unhandled.
    opened.catch(() => {});
    return await action(opened);
  }
  return {
    session: () => granted((opened) => opened.session()),
    request: (launch, body) => granted((opened) => opened.request(launch, body)),
    end: (launch) => granted((opened) => opened.end(launch)),
  };
}
const serviceOf = ({ SERVICE: service, SERVICE_TOKEN: tokens }: Env): Service => ({
  async fetch(url, init) {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${await tokens.getToken()}`);
    return await service.fetch(url, { ...init, headers });
  },
});

type Lending = ReturnType<typeof ownerBrowsers>;
// One object lends the browsers and named profiles of the owner.
export class Browsers extends OwnObject {
  #browsers = ownerBrowsers(this.ctx.storage);
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // A page asks whether its connection still works. This wakes nothing.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  [operations] = {
    take: (...args: Parameters<Lending["take"]>) => {
      const taken = this.#browsers.take(...args);
      this.#push();
      return taken;
    },
    use: (run: string) => {
      this.#browsers.use(run);
      this.#push();
    },
    release: (run: string, state: Released) => {
      this.#browsers.release(run, state);
      this.#push();
    },
    create: (...args: Parameters<Lending["create"]>) => {
      this.#browsers.create(...args);
      this.#push();
    },
    open: (...args: Parameters<Lending["open"]>) => this.#browsers.open(...args),
    tell: (task: string, state: Seen & { version: number }) => {
      this.#browsers.tell(task, state);
      this.#push();
    },
    list: () => this.#browsers.list(),
  };

  // The runtime can forget this object while its pages stay connected.
  #pushed: string | null = null;
  #push() {
    const text = JSON.stringify(this.#browsers.overview());
    if (text === this.#pushed) return;
    this.#pushed = text;
    for (const socket of this.ctx.getWebSockets()) send(socket, text);
  }
  // A page that lists the tasks. Its login ends at until. Without a WebSocket it
  // gets the list once.
  override async [respond](request: Request) {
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
  override async webSocketMessage(socket: WebSocket, text: string | ArrayBuffer) {
    if (typeof text !== "string" || socket.deserializeAttachment() <= Date.now()) return;
    const { stop, statistics } = JSON.parse(text);
    if (this.#browsers.overview().tasks.some(({ task, running }) => running && task === stop))
      await ask(this.env, exportsOf(this.ctx).Task.getByName(stop), "stop");
    if (Number.isInteger(statistics) && Math.abs(statistics) < 24 * 60)
      send(socket, JSON.stringify({ statistics: this.#browsers.statistics(statistics) }));
  }
  override webSocketClose(socket: WebSocket) {
    end(socket);
  }
  override async alarm() {
    const now = Date.now();
    const open: number[] = [];
    for (const socket of this.ctx.getWebSockets()) {
      const until: number = socket.deserializeAttachment();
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
    issue: (file: Granted) => this.#links.issue(file),
    find: (link: string) => this.#links.find(link),
  };
  override alarm() {
    this.#links.expire();
  }
}

// Every task is made by its name, which is also the folder of its files.
function nameOfTask({ id }: DurableObjectState) {
  if (!id.name) throw new Error("Task without a name");
  return id.name;
}

// One object per task, on its own Container. After an image update another object
// of this class starts the old copy and lends the profile in it. It has no task.
export class Task extends OwnObject {
  #name = nameOfTask(this.ctx);
  #objects = exportsOf(this.ctx);
  #log = logger({ task: this.#name });
  #files = taskFiles({
    sql: this.ctx.storage.sql,
    bucket: this.env.FILES,
    prefix: prefixOf(this.#name),
    issue: async (file) => {
      if (!this.env.FILES_HOST) throw new Error("FILES_HOST is not set");
      const shared = sharedOf(this.#objects.Transfers);
      const { link, expires } = await ask(this.env, shared, "issue", file);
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
      take: (...args) => ask(this.env, this.#shared(), "take", ...args),
      release: (...args) => ask(this.env, this.#shared(), "release", ...args),
      use: (...args) => ask(this.env, this.#shared(), "use", ...args),
      usage: (task) => ask(this.env, this.#objects.Task.getByName(task), "usage"),
      giveWay: (task) => ask(this.env, this.#objects.Task.getByName(task), "giveWay"),
      tell: (...args) => ask(this.env, this.#shared(), "tell", ...args),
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
  #key: string | null = null;

  #shared() {
    return sharedOf(this.#objects.Browsers);
  }
  get #container() {
    const { container } = this.ctx;
    if (!container) throw new Error("Unavailable container");
    return container;
  }
  [makeGuest](): Guest {
    const container = this.#container;
    const { ASSETS: assets, PATEAT: release } = this.env;
    const task = this.#name;
    const guest = containerGuest({
      container,
      image: container.images["browser"] ?? "",
      instance,
      lender: () => {
        const other = this.#objects.Task.getByName(lending + crypto.randomUUID());
        return {
          lend: (snapshot) => ask(this.env, other, "lend", snapshot),
          loanSize: () => ask(this.env, other, "loanSize"),
          loanPart: (part) => ask(this.env, other, "loanPart", part),
          checkLoan: () => ask(this.env, other, "checkLoan"),
          endLoan: () => ask(this.env, other, "endLoan"),
        };
      },
      connect: async ({ container: started }) => {
        const key = crypto.randomUUID();
        this.#key = key;
        const props = { task, key };
        const network = this.ctx.storage.kv.get<string>("network") ?? standard;
        const site = this.#objects.Network({ props: { ...props, network } });
        await Promise.all([
          started.interceptOutboundHttp("network.lustret.internal", site),
          started.interceptOutboundHttp("files.lustret.internal", this.#objects.Files({ props })),
        ]);
      },
      install: async ({ container: started, signal }) => {
        if (!release) return;
        if (!this.#vault) throw new Error("No vault for the release");
        const [launch] = await Promise.all([
          this.#vault.open(),
          prepareManaged({ assets, container, release, signal }),
        ]);
        // A later start could own the container by now.
        signal.throwIfAborted();
        const pateat = this.#objects.Pateat({ props: { task, launch } });
        await started.interceptOutboundHttp("pateat.invalid", pateat);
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
  [operations]: TaskOperations = {
    open: (profile, network) => {
      const opened = this.#session.open({ owner, task: this.#name, authorization, profile });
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
    loanSize: () => this.#loaned().size(),
    loanPart: (part: Part) => this.#loaned().part(part),
    checkLoan: () => this.#loaned().check(),
    endLoan: () => this.#endLoan(),
    runs: (key) => this.#key !== null && this.#key === key,
    allow: (bytes) => this.#files.allow(bytes),
    fits: (bytes) => this.#files.fits(bytes),
    askVault: async (launch, body) => (await this.#vault?.ask(launch, body)) ?? null,
    isCurrent: (launch) => this.#vault?.current(launch) ?? false,
  };
  // A WebSocket of the owner's page, until the login ends that opened it, or
  // what the page asks of Selkies.
  override async [respond](request: Request) {
    const url = new URL(request.url);
    const until = Number(url.searchParams.get("until"));
    const found = takeoverPath.exec(url.pathname);
    if (!found) return new Response(null, { status: 404 });
    const [, , kind, hand = null, path = ""] = found;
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
    // The rest of this starts right below.
    let page: ReturnType<ReturnType<typeof session>["connect"]> | undefined;
    let expiry: ReturnType<typeof setTimeout> | undefined;
    let look: ReturnType<typeof setInterval> | undefined;
    // Also when this side closes. The other one may ignore that.
    const left = () => {
      open = false;
      clearTimeout(expiry);
      clearInterval(look);
      page?.left();
    };
    const close = (reason?: string) => {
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
      send(text: string) {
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
    look = setInterval(() => page?.needed() || close("idle"), lookLimit);
    socket.addEventListener("close", left);
    socket.addEventListener("error", left);
    socket.addEventListener("message", ({ data }) => {
      if (open && typeof data === "string") page?.hear(data);
    });
    return new Response(null, { status: 101, webSocket: client });
  }
  override async alarm() {
    if (!this.#name.startsWith(lending)) {
      await this.#session.alarm();
      return;
    }
    // Come back if the Container does not stop. Its end deletes this alarm.
    this.ctx.waitUntil(this.ctx.storage.setAlarm(Date.now() + 60_000));
    await this.#endLoan();
  }
  #loan: ReturnType<typeof lendProfile> | null = null;
  #loaned() {
    if (!this.#loan) throw new Error("Unavailable loan");
    return this.#loan;
  }
  #loanEnded = false;
  // Start the old copy and begin to make an archive of its profile. The alarm stops the
  // Container if the task that asked is lost.
  #lend(snapshot: string) {
    if (this.#loanEnded) throw new Error("Ended loan");
    this.ctx.waitUntil(this.ctx.storage.setAlarm(Date.now() + loanLimit));
    this.#loan = lendProfile(this.#container, instance);
    return this.#loan.open(snapshot);
  }
  async #endLoan() {
    this.#loanEnded = true;
    await stopContainer(this.#container);
    await this.ctx.storage.deleteAll();
  }
}

// Where managed Pateat asks for the owner's vault and for its own service. The
// props name the launch, so nothing in the guest can.
export class Pateat extends WorkerEntrypoint<Env, PateatProps> {
  override fetch(request: Request) {
    const { task, launch } = this.ctx.props;
    const { PATEAT: release } = this.env;
    if (!release) return new Response(null, { status: 404 });
    const log = logger({ task });
    const object = exportsOf(this.ctx).Task.getByName(task);
    if (isService(request))
      return answerService(request, {
        extension: release.id,
        current: () => ask(this.env, object, "isCurrent", launch),
        service: serviceOf(this.env),
        log,
      });
    return answerVault(request, {
      extension: release.id,
      ask: (body) => ask(this.env, object, "askVault", launch, body),
      log,
    });
  }
}

// An entry point for the Container that runs for a task. Another Worker could bind
// to it and choose the props, but does not know the key.
abstract class ContainerEntrypoint<Props extends ContainerProps> extends WorkerEntrypoint<
  Env,
  Props
> {
  abstract [respond](request: Request): Promise<Response>;
  override async fetch(request: Request) {
    const { task, key } = this.ctx.props;
    const known = typeof task === "string" && typeof key === "string";
    if (!known || !(await ask(this.env, exportsOf(this.ctx).Task.getByName(task), "runs", key)))
      return new Response(null, { status: 403 });
    return this[respond](request);
  }
}

// Where each Container gets and keeps the files of its task.
export class Files extends ContainerEntrypoint<ContainerProps> {
  override [respond](request: Request) {
    const { task } = this.ctx.props;
    const askTask = (name: "allow" | "fits", bytes: number) =>
      ask(this.env, exportsOf(this.ctx).Task.getByName(task), name, bytes);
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
export class Network extends ContainerEntrypoint<NetworkProps> {
  override [respond](request: Request) {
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
const runtimeOf = (env: Env, ctx: object): PublicRuntime => {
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

// The RUNTIME binding of the earlier public Worker, which has checked the owner. Both
// hosts lead to that one until the infrastructure repository moves them. Its token
// says who it is, and its binding carries these values.
const consumer = "lustret-mcp";
export class Runtime extends WorkerEntrypoint<Env, { consumer?: string; scope?: string }> {
  async #check(token: string | null) {
    const { props } = this.ctx;
    if (props.consumer !== consumer || props.scope !== authorization)
      throw new Error("Unknown consumer");
    await checkCaller(this.env, token);
  }
  async call(name: Tool, args: Arguments, token: string) {
    await this.#check(token);
    return await runtimeOf(this.env, this.ctx).call(name, args);
  }
  override async fetch(request: Request) {
    await this.#check(request.headers.get(header));
    const runtime = runtimeOf(this.env, this.ctx);
    const { pathname } = new URL(request.url);
    if (pathname === listPath) return await runtime.tasks(request);
    const [, task] = takeoverPath.exec(pathname) ?? [];
    return await (task ? runtime.task(task, request) : runtime.file(request));
  }
}

export default createApp(({ env, executionCtx }) => runtimeOf(env as Env, executionCtx));
