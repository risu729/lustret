import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { ownerBrowsers } from "./browsers.mjs";
import { containerGuest, lendProfile, stopContainer } from "./container.mjs";
import { taskFiles } from "./files.mjs";
import { prepareManaged } from "./managed-package.mjs";
import { loanLimit } from "./move.mjs";
import { connectSite } from "./network.mjs";
import { answerService, isService } from "./service.mjs";
import { session } from "./session.mjs";
import { storage } from "./storage.mjs";
import { transfer, transferLinks } from "./transfers.mjs";
import { answerVault, vaultLaunches } from "./vault.mjs";

// The only caller is the public Worker, which has checked the owner. The binding
// carries these values, so no request can choose them.
const consumer = "lustret-mcp";
const authorization = "owner-v1";
const owner = "owner";
const prefixOf = (task) => `tasks/${task}/`;
const instance = "standard-1";
// The object that lends an old profile once. No task has such a name.
const lending = "lend/";
// The connection of the owner's page of one task and Selkies' page there, with the
// hand of a page that acts, and how long the first may stay open without a browser.
const uuid = "[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}";
const takeoverPath = new RegExp(`^/task/(${uuid})/(live|look|act)(?:/(${uuid}))?(/.*)?$`, "u");
const lookLimit = 10 * 60_000;

// One object lends the browsers and named profiles of the owner.
export class Browsers extends DurableObject {
  #browsers = ownerBrowsers(this.ctx.storage);

  take(run, profile, task) {
    return this.#browsers.take(run, profile, task);
  }
  release(run, state) {
    this.#browsers.release(run, state);
  }
  list() {
    return this.#browsers.list();
  }
}

// One object keeps the links to files of every task.
export class Transfers extends DurableObject {
  #links = transferLinks(this.ctx.storage);

  issue(file) {
    return this.#links.issue(file);
  }
  find(link) {
    return this.#links.find(link);
  }
  alarm() {
    this.#links.expire();
  }
}

// One object per task, on its own Container. After an image update another object
// of this class starts the old copy and lends the profile in it. It has no task.
export class Task extends DurableObject {
  #files = taskFiles({
    sql: this.ctx.storage.sql,
    bucket: this.env.FILES,
    prefix: prefixOf(this.ctx.id.name),
    issue: async (file) => {
      if (!this.env.FILES_HOST) throw new Error("FILES_HOST is not set");
      const { link, expires } = await this.ctx.exports.Transfers.getByName(owner).issue(file);
      return {
        url: `https://${this.env.FILES_HOST}/${link}`,
        expires: new Date(expires).toISOString(),
      };
    },
  });
  #session = session({
    files: this.#files,
    storage: this.ctx.storage,
    guest: this.guest(),
    // A stub that has failed once never works again, so use each for one call.
    browsers: {
      take: (...args) => this.#owned().take(...args),
      release: (...args) => this.#owned().release(...args),
      usage: (task) => this.ctx.exports.Task.getByName(task).usage(),
    },
    // Storage holds back every reply until this write is safe.
    setAlarm: (at) => this.ctx.waitUntil(this.ctx.storage.setAlarm(at)),
    waitUntil: (work) => this.ctx.waitUntil(work),
  });

  // VAULT, SERVICE, PATEAT and ASSETS will come together. They are not deployed yet.
  // PATEAT is its verified receipt. Without them Chrome starts without Pateat.
  #vault =
    this.env.PATEAT && vaultLaunches(this.env.VAULT, (body) => this.#session.answerPateat(body));

  #owned() {
    return this.ctx.exports.Browsers.getByName(owner);
  }
  guest() {
    const { container, exports, id } = this.ctx;
    const { ASSETS: assets, PATEAT: release } = this.env;
    const task = id.name;
    const guest = containerGuest({
      container,
      image: container.images.browser,
      instance,
      lender: () => exports.Task.getByName(lending + crypto.randomUUID()),
      prepare: async ({ container: started, signal }) => {
        const { Files, Network, Pateat } = exports;
        const own = Files({ props: { task } });
        await started.interceptOutboundHttp("network.lustret.internal", Network);
        await started.interceptOutboundHttp("files.lustret.internal", own);
        if (!release) return;
        await prepareManaged({ assets, container, release, signal });
        const launch = await this.#vault.open();
        await started.interceptOutboundHttp("pateat.invalid", Pateat({ props: { task, launch } }));
      },
      record: (reported) => this.#files.record(reported),
    });
    return {
      ...guest,
      stop: () => {
        this.#vault?.close();
        return guest.stop();
      },
    };
  }
  open(profile) {
    return this.#session.open({ owner, task: this.ctx.id.name, authorization, profile });
  }
  call(name, args) {
    return this.#session.call(name, args);
  }
  usage() {
    return this.#session.usage();
  }
  // A WebSocket of the owner's page, until the login ends that opened it, or
  // what the page asks of Selkies.
  async fetch(request) {
    const url = new URL(request.url);
    const until = Number(url.searchParams.get("until"));
    const [, , kind, hand = null, path] = takeoverPath.exec(url.pathname);
    if (kind !== "live") {
      const upgrade = request.headers.has("upgrade");
      const answer = await this.#session.desk(path, { hand, upgrade, until });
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
    return this.endLoan();
  }
  #loan;
  // Start the old copy and return its profile as an archive. The alarm stops the
  // Container if the task that asked is lost.
  lend(snapshot) {
    this.ctx.waitUntil(this.ctx.storage.setAlarm(Date.now() + loanLimit));
    this.#loan = lendProfile(this.ctx.container, instance);
    return this.#loan.open(snapshot);
  }
  checkLoan() {
    return this.#loan.check();
  }
  async endLoan() {
    await stopContainer(this.ctx.container);
    await this.ctx.storage.deleteAll();
  }
  allow(bytes) {
    return this.#files.allow(bytes);
  }
  askVault(launch, body) {
    return this.#vault?.ask(launch, body) ?? null;
  }
  isCurrent(launch) {
    return this.#vault?.current(launch) ?? false;
  }
}

// Where managed Pateat asks for the owner's vault and for its own service. The
// props name the launch, so nothing in the guest can.
export class Pateat extends WorkerEntrypoint {
  fetch(request) {
    const { task, launch } = this.ctx.props;
    const { PATEAT: release, SERVICE: service } = this.env;
    const owned = () => this.ctx.exports.Task.getByName(task);
    if (isService(request))
      return answerService(request, {
        extension: release.id,
        current: () => owned().isCurrent(launch),
        service,
      });
    return answerVault(request, {
      extension: release.id,
      ask: (body) => owned().askVault(launch, body),
    });
  }
}

// Where the mount in each Container keeps the files of its task.
export class Files extends WorkerEntrypoint {
  fetch(request) {
    const { task } = this.ctx.props;
    const answer = storage({
      bucket: this.env.FILES,
      prefix: prefixOf(task),
      allow: (bytes) => this.ctx.exports.Task.getByName(task).allow(bytes),
    });
    return answer(request);
  }
}

// Where the proxy in each Container asks for a connection to a site.
export class Network extends WorkerEntrypoint {
  fetch(request) {
    return connectSite(request, {
      route: this.env.NETWORK,
      blocked: this.env.BLOCKED_HOSTS,
      waitUntil: (work) => this.ctx.waitUntil(work),
    });
  }
}

function checkCaller(props) {
  if (props.consumer !== consumer || props.scope !== authorization)
    throw new Error("Unknown consumer");
}

// The private side of the RUNTIME binding.
export class Runtime extends WorkerEntrypoint {
  async call(name, args) {
    checkCaller(this.ctx.props);
    if (name === "open_session")
      return this.ctx.exports.Task.getByName(crypto.randomUUID()).open(args.profile ?? null);
    if (name === "list_profiles") return this.ctx.exports.Browsers.getByName(owner).list();
    const { task, ...rest } = args;
    return this.ctx.exports.Task.getByName(task).call(name, rest);
  }
  // The public Worker passes on requests for links without a login, and the
  // WebSockets of the owner's page after it has checked the login.
  fetch(request) {
    checkCaller(this.ctx.props);
    const [, task] = takeoverPath.exec(new URL(request.url).pathname) ?? [];
    if (task) return this.ctx.exports.Task.getByName(task).fetch(request);
    return transfer(request, {
      bucket: this.env.FILES,
      find: (link) => this.ctx.exports.Transfers.getByName(owner).find(link),
    });
  }
}

export default { fetch: () => new Response(null, { status: 404 }) };
